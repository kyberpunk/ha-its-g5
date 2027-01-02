"""Authenticated Home Assistant websocket commands and download view."""
from __future__ import annotations

import asyncio
import secrets
import sqlite3
import time
from datetime import timedelta

import probatio
from aiohttp import web
from homeassistant.components import websocket_api
from homeassistant.components.http import HomeAssistantView
from homeassistant.components.http.auth import async_sign_path
from homeassistant.components.http.const import KEY_HASS, KEY_HASS_USER
from homeassistant.exceptions import HomeAssistantError

from . import notifications
from .const import DOMAIN, EXPLORER_ACCESS_ALL, MAX_PACKET_ID, MAX_TIMESTAMP_US, PAGE_LIMIT
from .exports import MAX_EXPORT_BYTES, MAX_SELECTION, encode_json_value, encode_pcap
from .message_summary import message_summary
from .settings import explorer_access, normalize_settings

_FILTER = {
    probatio.Optional("receiver"): probatio.All(str, probatio.Length(max=128)),
    probatio.Optional("message_type"): probatio.All(str, probatio.Length(max=32)),
    probatio.Optional("station_id"): probatio.All(int, probatio.Range(min=0, max=0xFFFFFFFF)),
    probatio.Optional("security"): probatio.All(str, probatio.Length(max=32)),
    probatio.Optional("state"): probatio.All(str, probatio.Length(max=32)),
    probatio.Optional("start_us"): probatio.All(int, probatio.Range(min=0, max=MAX_TIMESTAMP_US)),
    probatio.Optional("end_us"): probatio.All(int, probatio.Range(min=0, max=MAX_TIMESTAMP_US)),
    probatio.Optional("search"): probatio.All(str, probatio.Length(max=200)),
    probatio.Optional("intersection_id"): probatio.All(int, probatio.Range(min=0, max=65535)),
    probatio.Optional("region"): probatio.All(int, probatio.Range(min=0, max=65535)),
    probatio.Optional("denm_origin"): probatio.All(int, probatio.Range(min=0, max=0xFFFFFFFF)),
    probatio.Optional("denm_sequence"): probatio.All(int, probatio.Range(min=0, max=65535)),
}
_ID = probatio.All(probatio.Any(int, probatio.Match(r"^[0-9]{1,19}$")), probatio.Coerce(int), probatio.Range(min=1, max=MAX_PACKET_ID))
_INDEX = probatio.All(int, probatio.Range(min=0, max=255))
_TIME = probatio.All(int, probatio.Range(min=0, max=MAX_TIMESTAMP_US))
_PAGE = {
    probatio.Optional("filters", default={}): _FILTER,
    probatio.Optional("limit", default=100): probatio.All(int, probatio.Range(min=1, max=PAGE_LIMIT)),
    probatio.Optional("cursor"): probatio.Any(None, probatio.ExactSequence((_TIME, _ID))),
}
_TICKET_SECONDS = 60
_TICKET_LIMIT = 64
_SETTINGS_ERRORS = {
    "invalid_settings": "Check the archive, map and notification settings.",
    "invalid_tiles": "Enter an HTTPS tile URL with {z}, {x}, {y} and its attribution.",
    "invalid_native_map": "Check the Home Assistant Map lifetimes and marker limit.",
    "confirm_mobile": "Confirm that other Home Assistant users may see mobile locations.",
    "invalid_destination": "Choose an available Home Assistant notification destination.",
}


class _RuntimeUnavailable(HomeAssistantError):
    """The integration is starting, shutting down or disabled."""


def _runtime(hass):
    runtime = hass.data.get(DOMAIN, {}).get("runtime")
    if runtime is None or runtime.closing:
        raise _RuntimeUnavailable("ITS-G5 Explorer is unavailable.")
    return runtime


def _can_read(runtime, user):
    return user.is_active and (user.is_admin or explorer_access(runtime.entry) == EXPLORER_ACCESS_ALL)


def _deny(connection, msg):
    connection.send_error(msg["id"], "unauthorized", "You do not have access to this ITS-G5 Explorer operation.")


def _wire(value, key=None):
    """Represent packet IDs and otherwise unsafe JavaScript integers exactly."""
    if isinstance(value, dict):
        return {name: _wire(child, name) for name, child in value.items() if name != "payload"}
    if isinstance(value, (tuple, list)):
        if key == "cursor" and len(value) == 2:
            return [value[0], str(value[1])]
        return [_wire(child) for child in value]
    if type(value) is int and (key in {"id", "packet_id", "source_packet_id", "snapshot_id"} or abs(value) > 2**53 - 1):
        return str(value)
    return value


async def _detail(runtime, packet_id):
    row = await runtime.db("detail", packet_id)
    if row is None:
        raise FileNotFoundError
    return row


def _public_row(row, result):
    return {
        **{key: value for key, value in row.items() if key != "payload"},
        "timestamp_source": "Home Assistant MQTT reception (UTC)",
        "tree": result.get("tree", []),
        "locations": result.get("locations", []),
        "references": result.get("references", []),
        **message_summary(row, result.get("references", ())),
        "notification_preview": notifications.preview(row, result or row),
    }


def _interval(msg):
    if msg["start_us"] >= msg["end_us"]:
        raise ValueError("The start time must precede the end time.")
    return msg["start_us"], msg["end_us"]


async def _query(runtime, msg, method):
    filters = msg["filters"]
    if "start_us" in filters and "end_us" in filters:
        _interval(filters)
    return await runtime.db(method, filters, msg["limit"], msg.get("cursor"))


async def _list(runtime, connection, msg):
    return await _query(runtime, msg, "query")


async def _groups(runtime, connection, msg):
    return await _query(runtime, msg, "groups")


async def _stations(runtime, connection, msg):
    return await _query(runtime, msg, "stations")


async def _map(runtime, connection, msg):
    filters = msg["filters"]
    if "start_us" in filters and "end_us" in filters:
        _interval(filters)
    mobile_since = None
    if msg["live"] and msg["mode"] == "latest":
        at_us = filters.get("end_us", time.time_ns() // 1000)
        mobile_since = at_us - runtime.settings.get("native_map_mobile_minutes", 5) * 60_000_000
    return await runtime.db(
        "map_points", filters, msg["limit"], msg["mode"], msg.get("bounds"),
        msg["extent_only"], mobile_since, msg.get("cam_trails", False),
    )


async def _cam_trail(runtime, connection, msg):
    start, end = _interval(msg)
    return await runtime.db(
        "cam_trail", msg["packet_id"], start, end, msg["limit"], msg.get("cursor"), msg.get("snapshot_id"),
    )


async def _inspected_row(runtime, row):
    result = await runtime.decode_row(row)
    if row["message_type"] != "SPATEM":
        packet = _public_row(row, result)
        if layouts := result.get("intersection_layouts"):
            packet["intersection_layouts"] = layouts
        if detail := result.get("ivim_detail"):
            packet["ivim_detail"] = detail
        return packet
    observations = await runtime.db("map_points", {"ids": [row["id"]]}, PAGE_LIMIT, "observations")
    derived = [point for point in observations["items"] if point["derived"]]
    packet = _public_row(row, {**result, "locations": [*result.get("locations", []), *derived]})
    packet["signal_intersections"] = [
        {"intersection_id": report["intersection_id"], "region": report.get("region"),
         "index": index, "revision": report["revision"], "groups": report["signal_states"],
         "clock": report["signal_clock"]}
        for index, report in enumerate(packet["references"]) if report["kind"] == "intersection" and report.get("signal_states")
    ]
    packet["signal_details"] = result.get("signal_details", {})
    return packet


async def _get_detail(runtime, connection, msg):
    return await _inspected_row(runtime, await _detail(runtime, msg["packet_id"]))


async def _intersection_layout(runtime, connection, msg):
    row = await _detail(runtime, msg["packet_id"])
    if row["message_type"] != "MAPEM" or row["state"] == "pending":
        raise ValueError("This packet has no decoded intersection layout.")
    result = await runtime.decode_row(row)
    layouts = result.get("intersection_layouts", [])
    index = msg["index"]
    if index >= len(layouts):
        raise ValueError("This intersection entry is unavailable.")
    record = {"packet_id": row["id"], "received_us": row["received_us"], "receiver": row["receiver"],
              "station_id": row["station_id"]}
    if msg.get("if_layout_key") == layouts[index]["layout_key"]:
        return {**record, "unchanged": True}
    return {**record, "layout": layouts[index]}


async def _intersection_signals(runtime, connection, msg):
    if direction := msg.get("direction"):
        if "cursor" not in msg:
            raise ValueError("Report navigation requires a recording cursor.")
        return {"adjacent": await runtime.db(
            "adjacent_signal", msg["packet_id"], msg["index"], msg["start_us"], msg["end_us"],
            msg.get("sender"), msg["cursor"], direction,
        )}
    return await runtime.db(
        "intersection_signals", msg["packet_id"], msg["index"], msg["start_us"], msg["end_us"],
        msg.get("sender"), msg["limit"], msg.get("cursor"), msg.get("since_us"),
    )


async def _status(runtime, connection, msg):
    status = runtime.status()
    if connection.user.is_admin:
        return status
    return {
        "recording": status["recording"],
        "receivers": status["receivers"],
        "settings": {key: status["settings"][key] for key in
                     ("use_default_tiles", "tile_url", "tile_attribution", "receiver_names")},
    }


async def _configure(runtime, connection, msg):
    changes = msg["settings"]
    if set(changes) & {"packet_topic", "status_topic"}:
        raise ValueError("Change MQTT topic patterns in the Home Assistant integration options.")
    if "explorer_access" in changes:
        raise ValueError("Change Explorer access in the Home Assistant integration options.")
    try:
        updated = normalize_settings(runtime.settings, changes)
        if updated["native_map_enabled"] and updated["native_map_mobile"] and not (
            runtime.settings["native_map_enabled"] and runtime.settings["native_map_mobile"]
        ) and not msg["confirm_mobile"]:
            raise ValueError("confirm_mobile")
        if set(changes) & {"notify_rules", "notify_companion_actions"}:
            targets = {item["id"] for item in notifications.destinations(runtime.hass, updated)}
            if any(rule["enabled"] and rule["destination"] not in targets for rule in updated["notify_rules"]):
                raise ValueError("invalid_destination")
    except ValueError as err:
        raise ValueError(_SETTINGS_ERRORS.get(str(err), _SETTINGS_ERRORS["invalid_settings"])) from err
    refresh_locations = any(
        runtime.settings[key] != updated[key] for key in changes
        if key.startswith("native_map_") or key in ("receivers", "retention_days")
    )
    updated["explorer_access"] = explorer_access(runtime.entry)
    runtime.hass.config_entries.async_update_entry(runtime.entry, options=updated)
    runtime.settings = updated
    runtime._wake_storage.set()
    if refresh_locations and runtime.native_map is not None:
        await runtime.native_map.refresh()
    runtime.emit("status")
    return runtime.status()


async def _destinations(runtime, connection, msg):
    return {"items": notifications.destinations(runtime.hass, runtime.settings)}


async def _notify(runtime, connection, msg):
    row = await _detail(runtime, msg["packet_id"])
    async with asyncio.timeout(15):
        await notifications.send(
            runtime.hass, runtime.settings, msg["destination"], row, row, connection.context(msg)
        )
    return {"called": True}


async def _delete(runtime, connection, msg):
    start, end = _interval(msg)
    if not msg["confirm"]:
        count, ceiling = await runtime.db("range_snapshot", start, end)
        current_time = time.monotonic()
        runtime.delete_previews = {
            token: preview for token, preview in runtime.delete_previews.items() if preview[0] > current_time
        }
        if len(runtime.delete_previews) >= _TICKET_LIMIT:
            raise ValueError("Too many pending deletion previews. Try again shortly.")
        token = secrets.token_urlsafe(24)
        runtime.delete_previews[token] = (current_time + 120, connection.user.id, start, end, ceiling)
        return {"count": count, "preview_token": token}
    if token := msg.get("preview_token"):
        preview = runtime.delete_previews.get(token)
        if not preview or preview[0] <= time.monotonic() or preview[1:4] != (connection.user.id, start, end):
            raise ValueError("This deletion preview has expired. Request a new preview.")
        ceiling = runtime.delete_previews.pop(token)[4]
    else:
        _, ceiling = await runtime.db("range_snapshot", start, end)
    deleted = 0
    while True:
        batch = await runtime.db("delete_range", start, end, 500, ceiling)
        deleted += batch
        if batch < 500:
            break
    if deleted and runtime.native_map is not None and runtime.settings["native_map_enabled"]:
        await runtime.native_map.refresh()
    runtime.emit("packets")
    return {"count": deleted, "deleted": deleted}


async def _download(runtime, connection, msg):
    ids = list(dict.fromkeys(msg["packet_ids"]))
    export_format = msg["format"]
    if export_format == "raw" and len(ids) != 1:
        raise ValueError("Select exactly one packet for an original byte download.")
    if not connection.refresh_token_id:
        raise HomeAssistantError("No current Home Assistant session is available for this download.")
    await _detail(runtime, ids[0])
    current_time = time.monotonic()
    runtime.tickets = {token: item for token, item in runtime.tickets.items() if item[0] > current_time}
    if len(runtime.tickets) >= _TICKET_LIMIT:
        raise ValueError("Too many pending downloads. Try again shortly.")
    token = secrets.token_urlsafe(24)
    filename = f"its-g5-{ids[0] if len(ids) == 1 else 'selection'}.{('bin' if export_format == 'raw' else export_format)}"
    runtime.tickets[token] = (current_time + _TICKET_SECONDS, connection.user.id, ids, export_format, filename)
    return {
        "url": async_sign_path(
            runtime.hass, f"/api/{DOMAIN}/download/{token}", timedelta(seconds=_TICKET_SECONDS),
            refresh_token_id=connection.refresh_token_id,
        ),
        "filename": filename,
    }


def _subscribe(hass, connection, msg):
    try:
        runtime = _runtime(hass)
    except _RuntimeUnavailable as err:
        connection.send_error(msg["id"], "unavailable", str(err))
        return
    if not _can_read(runtime, connection.user):
        _deny(connection, msg)
        return

    def send(event):
        active = hass.data[DOMAIN].get("runtime")
        if active is not None and not active.closing and _can_read(active, connection.user):
            connection.send_message(websocket_api.event_message(msg["id"], event))

    listeners = hass.data[DOMAIN]["live_listeners"]
    listeners.add(send)
    connection.subscriptions[msg["id"]] = lambda: listeners.discard(send)
    connection.send_result(msg["id"])


def _register(hass, name, schema, function, *, admin_only):
    @websocket_api.websocket_command({probatio.Required("type"): f"{DOMAIN}/{name}", **schema})
    @websocket_api.async_response
    async def command(hass, connection, msg):
        user = connection.user
        if admin_only and not (user.is_admin and user.is_active):
            _deny(connection, msg)
            return
        try:
            runtime = _runtime(hass)
            if not _can_read(runtime, user):
                _deny(connection, msg)
                return
            result = await function(runtime, connection, msg)
            if not _can_read(runtime, user) or (admin_only and not user.is_admin):
                _deny(connection, msg)
                return
            connection.send_result(msg["id"], _wire(result))
        except FileNotFoundError:
            connection.send_error(msg["id"], "not_found", "This packet has expired or is no longer available.")
        except ValueError as err:
            connection.send_error(msg["id"], "invalid_input", str(err))
        except TimeoutError:
            connection.send_error(msg["id"], "timeout", "The Home Assistant call timed out.")
        except _RuntimeUnavailable as err:
            connection.send_error(msg["id"], "unavailable", str(err))
        except (sqlite3.Error, OSError, RuntimeError):
            connection.send_error(msg["id"], "archive_error", "The archive is temporarily unavailable.")
        except HomeAssistantError as err:
            connection.send_error(msg["id"], "ha_error", str(err))

    websocket_api.async_register_command(hass, command)


def register(hass):
    """Register global handlers once. Each resolves the current entry."""
    read_routes = {
        "list": (_PAGE, _list),
        "groups": (_PAGE, _groups),
        "stations": (_PAGE, _stations),
        "map": ({
            probatio.Optional("filters", default={}): _FILTER,
            probatio.Optional("limit", default=300): probatio.All(int, probatio.Range(min=1, max=PAGE_LIMIT)),
            probatio.Optional("mode", default="latest"): probatio.In({"latest", "observations"}),
            probatio.Optional("extent_only", default=False): bool,
            probatio.Optional("cam_trails", default=False): bool,
            probatio.Optional("live", default=False): bool,
            probatio.Optional("bounds"): probatio.ExactSequence((
                probatio.All(probatio.Coerce(float), probatio.Range(min=-180, max=180)),
                probatio.All(probatio.Coerce(float), probatio.Range(min=-90, max=90)),
                probatio.All(probatio.Coerce(float), probatio.Range(min=-180, max=180)),
                probatio.All(probatio.Coerce(float), probatio.Range(min=-90, max=90)),
            )),
        }, _map),
        "cam_trail": ({
            probatio.Required("packet_id"): _ID,
            probatio.Required("start_us"): _TIME,
            probatio.Required("end_us"): _TIME,
            probatio.Optional("limit", default=500): probatio.All(int, probatio.Range(min=2, max=PAGE_LIMIT)),
            probatio.Optional("cursor"): probatio.ExactSequence((_TIME, _ID)),
            probatio.Optional("snapshot_id"): _ID,
        }, _cam_trail),
        "detail": ({probatio.Required("packet_id"): _ID}, _get_detail),
        "intersection": ({
            probatio.Required("packet_id"): _ID, probatio.Required("index"): _INDEX,
            probatio.Optional("if_layout_key"): probatio.All(str, probatio.Match(r"^[0-9a-f]{64}$")),
        }, _intersection_layout),
        "intersection_signals": ({
            probatio.Required("packet_id"): _ID, probatio.Required("index"): _INDEX,
            probatio.Required("start_us"): _TIME, probatio.Required("end_us"): _TIME,
            probatio.Optional("sender"): probatio.All(int, probatio.Range(min=0, max=0xFFFFFFFF)),
            probatio.Optional("limit", default=500): probatio.All(int, probatio.Range(min=1, max=500)),
            probatio.Optional("cursor"): probatio.ExactSequence((_TIME, _ID)),
            probatio.Optional("since_us"): _TIME,
            probatio.Optional("direction"): probatio.In({"previous", "next"}),
        }, _intersection_signals),
        "status": ({}, _status),
        "download": ({
            probatio.Required("packet_ids"): probatio.All([_ID], probatio.Length(min=1, max=MAX_SELECTION)),
            probatio.Required("format"): probatio.In({"raw", "json", "pcap"}),
        }, _download),
    }
    admin_routes = {
        "configure": ({probatio.Required("settings"): dict,
                       probatio.Optional("confirm_mobile", default=False): bool}, _configure),
        "destinations": ({}, _destinations),
        "notify": ({
            probatio.Required("packet_id"): _ID, probatio.Required("destination"): probatio.All(str, probatio.Length(max=100)),
        }, _notify),
        "delete": ({
            probatio.Required("start_us"): _TIME, probatio.Required("end_us"): _TIME,
            probatio.Optional("confirm", default=False): bool,
            probatio.Optional("preview_token"): probatio.All(str, probatio.Length(max=64)),
        }, _delete),
    }
    for name, (schema, function) in read_routes.items():
        _register(hass, name, schema, function, admin_only=False)
    for name, (schema, function) in admin_routes.items():
        _register(hass, name, schema, function, admin_only=True)

    @websocket_api.websocket_command({probatio.Required("type"): f"{DOMAIN}/subscribe"})
    @websocket_api.async_response
    async def subscribe(hass, connection, msg):
        _subscribe(hass, connection, msg)

    websocket_api.async_register_command(hass, subscribe)
    hass.http.register_view(DownloadView())


class DownloadView(HomeAssistantView):
    """Serve a limited export only for the authorized user who requested it."""

    name = f"api:{DOMAIN}:download"
    url = f"/api/{DOMAIN}/download/{{token}}"
    requires_auth = True

    async def get(self, request, token):
        user = request[KEY_HASS_USER]
        try:
            runtime = _runtime(request.app[KEY_HASS])
        except _RuntimeUnavailable as err:
            raise web.HTTPServiceUnavailable from err
        if not _can_read(runtime, user):
            raise web.HTTPForbidden
        ticket = runtime.tickets.get(token)
        if not ticket or ticket[0] <= time.monotonic() or user.id != ticket[1]:
            raise web.HTTPNotFound
        del runtime.tickets[token]
        _, _, ids, export_format, filename = ticket
        try:
            rows = []
            size = 0
            for packet_id in ids:
                row = await _detail(runtime, packet_id)
                size += len(row["payload"])
                if size > MAX_EXPORT_BYTES:
                    raise ValueError("This selection exceeds the export size limit.")
                rows.append(row)
            if export_format == "raw":
                result = rows[0]["payload"]
                mime = "application/octet-stream"
            elif export_format == "pcap":
                result = await runtime.hass.async_add_executor_job(encode_pcap, rows)
                mime = "application/vnd.tcpdump.pcap"
            else:
                data = bytearray(b'{"packets":[')
                for index, row in enumerate(rows):
                    if index:
                        data.extend(b",")
                    detail = await _inspected_row(runtime, row)
                    data.extend(await runtime.hass.async_add_executor_job(
                        encode_json_value, detail, MAX_EXPORT_BYTES - len(data) - 2
                    ))
                data.extend(b"]}")
                result = bytes(data)
                mime = "application/json"
        except FileNotFoundError as err:
            raise web.HTTPNotFound(text="A selected packet has expired.") from err
        except ValueError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        except (sqlite3.Error, OSError, RuntimeError) as err:
            raise web.HTTPServiceUnavailable(text="The archive is temporarily unavailable.") from err
        if not _can_read(runtime, user):
            raise web.HTTPForbidden
        return web.Response(body=result, content_type=mime, headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        })
