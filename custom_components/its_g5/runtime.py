"""Home Assistant lifecycle, bounded ingestion and archive workers."""
from __future__ import annotations

import asyncio
import logging
import shutil
import sqlite3
import time
from collections import Counter, OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from functools import partial
from pathlib import Path

from homeassistant.components import mqtt, persistent_notification
from homeassistant.core import callback

from . import notifications
from .const import (
    BATCH_SECONDS,
    BATCH_SIZE,
    DEFAULTS,
    DOMAIN,
    MAX_FRAME_BYTES,
    QUEUE_BYTES,
    QUEUE_PACKETS,
)
from .settings import receiver_for

_LOGGER = logging.getLogger(__name__)
_MIB = 1024 * 1024
_STORAGE_INTERVAL = 5
_AUTOMATIC_MAX_AGE_US = 30_000_000


def now_us():
    return time.time_ns() // 1000


def _open_archive(path):
    from .archive import Archive

    path.parent.mkdir(parents=True, exist_ok=True)
    return Archive(path)


def _decode(payload, include_tree):
    from .decoder import decode

    return decode(payload, include_tree=include_tree)


class Explorer:
    """Own state for the single active Home Assistant config entry."""

    def __init__(self, hass, entry):
        self.hass = hass
        self.entry = entry
        self.settings = {**DEFAULTS, **entry.data, **entry.options}
        self.path = Path(hass.config.path(DOMAIN, "archive.sqlite3"))
        self.archive = None
        self.native_map = None
        self.counters = Counter()
        self.listeners = set()
        self.receiver_rows = {}
        self.free_bytes = None
        self.storage_bytes = 0
        self.archive_count = 0
        self.decode_states = {}
        self.warnings = {}
        self.recording = False
        self.mqtt_subscribed = False
        self.closing = False
        self.tickets = {}
        self.delete_previews = {}
        self._database = ThreadPoolExecutor(max_workers=1, thread_name_prefix="its-g5-archive")
        self._decoder = ThreadPoolExecutor(max_workers=1, thread_name_prefix="its-g5-decode")
        self._queue = deque()
        self._queue_bytes = 0
        self._statuses = {}
        self._wake_ingest = asyncio.Event()
        self._wake_decode = asyncio.Event()
        self._wake_storage = asyncio.Event()
        self._unsubscribers = []
        self._tasks = []
        self._live = OrderedDict()
        self._decoded = OrderedDict()
        self._notify_queue = asyncio.Queue(maxsize=32)
        self._gate = notifications.RuleGate()
        self._stopped = asyncio.Event()

    async def _database_call(self, function, *args):
        return await self.hass.loop.run_in_executor(self._database, partial(function, *args))

    async def db(self, method, *args):
        if self.closing or self.archive is None:
            raise RuntimeError("The ITS-G5 archive is unavailable.")
        return await self._database_call(getattr(self.archive, method), *args)

    async def start(self):
        self.archive = await self._database_call(_open_archive, self.path)
        await self._check_storage()
        await self._refresh_receivers()
        self._unsubscribers.append(await mqtt.async_subscribe(
            self.hass, self.settings["packet_topic"], self._on_packet, qos=0, encoding=None
        ))
        self._unsubscribers.extend((
            mqtt.async_on_subscribe_done(self.hass, self.settings["packet_topic"], 0, self._on_subscribe_done),
            mqtt.async_subscribe_connection_status(self.hass, self._on_mqtt_connection),
        ))
        if self.settings["status_topic"]:
            self._unsubscribers.append(await mqtt.async_subscribe(
                self.hass, self.settings["status_topic"], self._on_status, qos=0, encoding=None
            ))
        self._ingest_task = self.entry.async_create_background_task(self.hass, self._ingest(), "its-g5-ingestion")
        self._tasks = [
            self._ingest_task,
            self.entry.async_create_background_task(self.hass, self._decode_pending(), "its-g5-decoder"),
            self.entry.async_create_background_task(self.hass, self._maintain(), "its-g5-maintenance"),
            self.entry.async_create_background_task(self.hass, self._send_automatic(), "its-g5-notifications"),
        ]
        self._wake_decode.set()

    async def stop(self):
        if self.closing:
            await self._stopped.wait()
            return
        self.closing = True
        self.recording = False
        try:
            if self.native_map is not None:
                await self.native_map.stop()
            for unsubscribe in self._unsubscribers:
                unsubscribe()
            self._wake_ingest.set()
            for task in self._tasks[1:]:
                task.cancel()
            if self._tasks:
                with suppress(TimeoutError, asyncio.CancelledError):
                    await asyncio.wait_for(self._tasks[0], timeout=5)
                await asyncio.gather(*self._tasks, return_exceptions=True)
            self.counters["dropped_shutdown"] += len(self._queue)
            if self.archive is not None:
                await self._database_call(self.archive.close)
                self.archive = None
        finally:
            self._database.shutdown(wait=False, cancel_futures=True)
            self._decoder.shutdown(wait=False, cancel_futures=True)
            self._stopped.set()
            self.emit("status")
            self.listeners.clear()
            self.tickets.clear()
            self.delete_previews.clear()

    @callback
    def emit(self, kind):
        event = {"kind": kind}
        for listener in tuple(self.listeners | self.hass.data[DOMAIN]["live_listeners"]):
            listener(event)

    @callback
    def _on_mqtt_connection(self, connected):
        if not connected:
            self.mqtt_subscribed = False
        self.emit("status")

    @callback
    def _on_subscribe_done(self):
        if not self.closing and not self.mqtt_subscribed:
            self.mqtt_subscribed = True
            self.emit("status")

    @callback
    def _on_packet(self, message):
        received_us = now_us()
        receiver = receiver_for(self.settings["packet_topic"], message.topic)
        if self.closing or not receiver or (self.settings["receivers"] and receiver not in self.settings["receivers"]):
            return
        self._on_subscribe_done()
        if message.retain:
            self.counters["ignored_retained"] += 1
            return
        self.counters["received"] += 1
        if not self.recording:
            self.counters["dropped_paused"] += 1
            return
        payload = message.payload
        if not isinstance(payload, bytes) or len(payload) > MAX_FRAME_BYTES:
            self.counters["dropped_payload"] += 1
            return
        if len(self._queue) >= QUEUE_PACKETS or self._queue_bytes + len(payload) > QUEUE_BYTES:
            self.counters["dropped_overload"] += 1
            return
        self._queue.append({"receiver": receiver, "topic": message.topic, "received_us": received_us, "payload": payload})
        self._queue_bytes += len(payload)
        self.counters["queue_high_water"] = max(self.counters["queue_high_water"], len(self._queue))
        if len(self._queue) == 1 or len(self._queue) == BATCH_SIZE:
            self._wake_ingest.set()

    @callback
    def _on_status(self, message):
        receiver = receiver_for(self.settings["status_topic"], message.topic)
        if self.closing or not receiver or (self.settings["receivers"] and receiver not in self.settings["receivers"]):
            return
        if not isinstance(message.payload, bytes) or len(message.payload) > 32:
            return
        value = message.payload.strip().lower()
        if value not in (b"online", b"offline"):
            return
        if receiver not in self._statuses and len(self._statuses) >= QUEUE_PACKETS:
            self.counters["dropped_status"] += 1
            return
        self._statuses[receiver] = (value == b"online", now_us())
        self._wake_ingest.set()

    async def _ingest(self):
        while not self.closing or self._queue or self._statuses:
            await self._wake_ingest.wait()
            self._wake_ingest.clear()
            if self._queue and len(self._queue) < BATCH_SIZE and not self.closing:
                with suppress(TimeoutError):
                    await asyncio.wait_for(self._wake_ingest.wait(), BATCH_SECONDS)
                self._wake_ingest.clear()
            batch = []
            while self._queue and len(batch) < BATCH_SIZE:
                record = self._queue.popleft()
                self._queue_bytes -= len(record["payload"])
                batch.append(record)
            statuses = list(self._statuses.items())[:BATCH_SIZE]
            for receiver, _ in statuses:
                del self._statuses[receiver]
            if self._queue or self._statuses:
                self._wake_ingest.set()
            if batch:
                try:
                    ids = await self._database_call(self.archive.insert_many, batch)
                except (OSError, sqlite3.Error) as err:
                    self.counters["dropped_write_error"] += len(batch)
                    self._write_failed(err)
                else:
                    self.counters["committed"] += len(ids)
                    for packet_id, record in zip(ids, batch):
                        if not record["topic"].startswith("lab/"):
                            self._live[packet_id] = record["received_us"]
                            if len(self._live) > QUEUE_PACKETS:
                                self._live.popitem(last=False)
                    self._wake_decode.set()
            try:
                for receiver, (online, received_us) in statuses:
                    await self._database_call(self.archive.record_status, receiver, online, received_us)
            except (OSError, sqlite3.Error) as err:
                self._write_failed(err)

    @callback
    def _write_failed(self, error):
        if "archive_write" not in self.warnings:
            _LOGGER.warning("ITS-G5 archive write failed (%s)", type(error).__name__)
        self.recording = False
        self._warn("archive_write", "An archive write failed. Recording is paused until a write check succeeds.")

    async def _decode_pending(self):
        since_update = False
        last_update = 0.0
        while not self.closing:
            await self._wake_decode.wait()
            self._wake_decode.clear()
            try:
                rows = await self.db("pending", 20)
            except (OSError, sqlite3.Error) as err:
                self._write_failed(err)
                continue
            for row in rows:
                packet_id = row["id"]
                result = await self._decode_payload(row["payload"], include_tree=False)
                try:
                    saved = await self.db("save_decode", packet_id, result)
                except (OSError, sqlite3.Error) as err:
                    self._write_failed(err)
                    break
                first_live = self._live.pop(packet_id, None)
                if not saved:
                    continue
                since_update = True
                if self.native_map is not None and self.settings["native_map_enabled"]:
                    self.native_map.observe(
                        {"id": packet_id, "receiver": row["receiver"], "topic": row["topic"],
                         "received_us": row["received_us"]}, result,
                    )
                if first_live is not None and now_us() - first_live <= _AUTOMATIC_MAX_AGE_US:
                    allowed, suppressed = self._gate.select(self.settings["notify_rules"], row, result)
                    self.counters["notifications_suppressed"] += suppressed
                    for target in allowed:
                        try:
                            self._notify_queue.put_nowait((target, row, result))
                        except asyncio.QueueFull:
                            self.counters["notifications_suppressed"] += 1
                if time.monotonic() - last_update >= 1:
                    self.emit("packets")
                    last_update = time.monotonic()
                    since_update = False
            else:
                if rows:
                    self._wake_decode.set()
                if since_update and not rows:
                    self.emit("packets")
                    last_update = time.monotonic()
                    since_update = False

    @callback
    def _remember(self, packet_id, result):
        self._decoded[packet_id] = result
        self._decoded.move_to_end(packet_id)
        if len(self._decoded) > 16:
            self._decoded.popitem(last=False)

    async def _decode_payload(self, payload, *, include_tree=True):
        try:
            return await self.hass.loop.run_in_executor(self._decoder, _decode, payload, include_tree)
        except Exception:
            self.counters["decoder_errors"] += 1
            _LOGGER.debug("ITS-G5 decoder could not process a stored frame", exc_info=True)
            return {
                "state": "partial", "error": "decoder_error", "version": "runtime",
                "security": "indeterminate", "summary": "Decoder error",
                "tree": [], "locations": [], "references": [],
            }

    async def decode_row(self, row):
        if row["state"] == "pending":
            return {"tree": [], "locations": [], "references": []}
        packet_id = row["id"]
        result = self._decoded.get(packet_id)
        if result is None:
            result = await self._decode_payload(row["payload"])
            self._remember(packet_id, result)
        return result

    async def _send_automatic(self):
        while True:
            target, row, result = await self._notify_queue.get()
            if now_us() - row["received_us"] > _AUTOMATIC_MAX_AGE_US or not any(
                rule["destination"] == target and notifications.rule_matches(rule, row, result)
                for rule in self.settings["notify_rules"]
            ):
                self.counters["notifications_suppressed"] += 1
                continue
            try:
                async with asyncio.timeout(10):
                    if not await self.db("contains", row["id"]):
                        self.counters["notifications_suppressed"] += 1
                        continue
                    await notifications.send(self.hass, self.settings, target, row, result)
            except Exception:
                self.counters["notification_failures"] += 1
                _LOGGER.debug("ITS-G5 automatic notification call failed", exc_info=True)
            else:
                self.counters["notifications_called"] += 1

    @callback
    def _warn(self, condition, message=None):
        notice_id = f"{DOMAIN}_{condition}"
        if message and self.warnings.get(condition) != message:
            self.warnings[condition] = message
            persistent_notification.async_create(self.hass, message, "ITS-G5 Explorer", notice_id)
        elif message is None and condition in self.warnings:
            del self.warnings[condition]
            persistent_notification.async_dismiss(self.hass, notice_id)

    async def _check_storage(self):
        reserve = self.settings["reserve_mb"] * _MIB
        try:
            self.free_bytes = (await self._database_call(shutil.disk_usage, self.path.parent)).free
        except OSError as err:
            self._write_failed(err)
            return
        self._warn(
            "low_space",
            "Archive disk space is below the warning threshold."
            if self.free_bytes < reserve + max(16 * _MIB, reserve // 4) else None,
        )
        self._warn(
            "paused_space",
            "Recording is paused because free disk space is below the configured reserve."
            if self.free_bytes < reserve else None,
        )
        if "paused_space" in self.warnings:
            self.recording = False
            return
        if "archive_write" in self.warnings:
            try:
                await self._database_call(self.archive.write_probe)
            except (OSError, sqlite3.Error):
                return
            self._warn("archive_write")
            self._wake_decode.set()
        self.recording = not self.closing

    async def _refresh_receivers(self):
        stats = await self.db("stats")
        self.receiver_rows = {row["receiver"]: row for row in stats["receivers"]}
        self.storage_bytes = stats["size_bytes"]
        self.archive_count = stats["packet_count"]
        self.decode_states = stats["decode_states"]

    async def _maintain(self):
        while not self.closing:
            self._wake_storage.clear()
            try:
                await self._check_storage()
                retention = self.settings["retention_days"]
                if retention is not None and "archive_write" not in self.warnings:
                    expired = await self.db("expire", now_us() - retention * 86400 * 1_000_000, 500)
                    if expired:
                        self.emit("packets")
                await self._refresh_receivers()
            except (OSError, sqlite3.Error) as err:
                self._write_failed(err)
            self.emit("status")
            with suppress(TimeoutError):
                await asyncio.wait_for(self._wake_storage.wait(), _STORAGE_INTERVAL)

    @callback
    def status(self):
        settings = self.settings
        configured = set(settings["receivers"]) | settings["receiver_names"].keys()
        rows = []
        for receiver in sorted(configured | self.receiver_rows.keys()):
            row = self.receiver_rows.get(receiver, {})
            online = row.get("online")
            rows.append({
                "id": receiver,
                "name": settings["receiver_names"].get(receiver, receiver),
                "enabled": not settings["receivers"] or receiver in settings["receivers"],
                "status": None if online is None else "online" if online else "offline",
                "status_received_us": row.get("status_received_us"),
                "received_count": row.get("packet_count", 0),
                "last_received_us": row.get("last_received_us"),
            })
        try:
            mqtt_connected = mqtt.is_connected(self.hass)
        except KeyError:
            mqtt_connected = False
        return {
            "recording": self.recording,
            "mqtt_connected": mqtt_connected,
            "mqtt_subscribed": mqtt_connected and self.mqtt_subscribed,
            "storage_bytes": self.storage_bytes,
            "archive_count": self.archive_count,
            "decode_states": self.decode_states,
            "queue_depth": len(self._queue),
            "free_bytes": self.free_bytes,
            "warnings": list(self.warnings.values()),
            "counters": dict(self.counters),
            "settings": settings,
            "receivers": rows,
            "native_map": self.native_map.status if self.native_map is not None else None,
        }
