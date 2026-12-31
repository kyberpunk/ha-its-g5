"""Repeatable short Docker lab throughput and query latency sample."""
from __future__ import annotations

import argparse
import asyncio
import json
import statistics
import sys
import time
from pathlib import Path

import aiohttp
from lab_smoke import LAB_TOPIC, NATIVE_TOPIC, Socket, eventually, lab_auth, native_states, prepare, set_lab_topic
from paho.mqtt import client as mqtt


def send_frames(topic, payload, rate, count):
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    client.connect("broker", 1883)
    client.loop_start()
    started = time.monotonic()
    try:
        for index in range(count):
            delay = started + index / rate - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            client.publish(topic, payload, qos=0).wait_for_publish(5)
    finally:
        client.disconnect()
        client.loop_stop()
    return time.monotonic() - started


def percentile_95(samples):
    if len(samples) < 2:
        return samples[0]
    return statistics.quantiles(samples, n=20, method="inclusive")[18]


async def measure(socket, payload, rate, seconds, *, topic=LAB_TOPIC, sharing=False):
    count = rate * seconds
    started_us = time.time_ns() // 1000
    receiver = f"bench-{started_us}"
    filters = {"receiver": receiver, "start_us": started_us}
    if topic == NATIVE_TOPIC:
        await socket.call("its_g5/configure", settings={
            "receivers": [receiver], "native_map_enabled": sharing, "native_map_rsus": True,
            "native_map_mobile": False,
        })
    baseline = await socket.call("its_g5/status")
    event_start = len(socket.events)
    task = asyncio.create_task(asyncio.to_thread(send_frames, topic.replace("+", receiver), payload, rate, count))
    max_observation_lag = 0.0
    seen = set()
    raw_latency = []
    map_latency = []
    pending = 0

    async def sample():
        nonlocal max_observation_lag, pending
        start = time.monotonic_ns()
        response = await socket.call("its_g5/list", filters=filters, limit=500)
        raw_latency.append((time.monotonic_ns() - start) / 1e6)
        clock = time.time_ns() // 1000
        for row in response["items"]:
            if row["id"] not in seen:
                max_observation_lag = max(max_observation_lag, (clock - row["received_us"]) / 1000)
                seen.add(row["id"])
        pending = max(pending, sum(row["state"] == "pending" for row in response["items"]))
        start = time.monotonic_ns()
        await socket.call("its_g5/map", filters=filters, mode="latest", live=True)
        map_latency.append((time.monotonic_ns() - start) / 1e6)
        return response

    await eventually(
        sample, lambda response: len(seen) == count
        and not any(row["state"] == "pending" for row in response["items"]),
        timeout=seconds + 30,
    )
    duration = await task
    report = await eventually(
        lambda: socket.call("its_g5/status"),
        lambda status: any(item["id"] == receiver for item in status["receivers"]),
    )
    counters = report["counters"]
    dropped = sum(value - baseline["counters"].get(key, 0) for key, value in counters.items()
                  if key.startswith("dropped_"))
    measured_bytes = report["storage_bytes"] - baseline["storage_bytes"]
    markers = await eventually(lambda: native_states(socket), lambda states: len(states) == int(sharing))
    native_writes = sum(
        event.get("data", {}).get("entity_id", "").startswith("geo_location.its_g5_")
        for event in socket.events[event_start:]
    )
    return {
        "target_packets_per_second": rate,
        "committed": len(seen), "dropped": dropped,
        "publisher_elapsed_seconds": round(duration, 2),
        "list_round_trip_p95_ms": round(percentile_95(raw_latency), 2),
        "map_round_trip_p95_ms": round(percentile_95(map_latency), 2),
        "native_sharing_enabled": sharing,
        "native_markers": len(markers),
        "native_state_changes": native_writes,
        "max_first_query_visibility_lag_ms": round(max_observation_lag, 2),
        "max_sampled_pending_rows": pending,
        "queue_high_water": counters.get("queue_high_water", 0),
        "database_plus_wal_delta_bytes": measured_bytes,
    }


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rate", type=int, choices=(1, 10, 50), action="append")
    parser.add_argument("--seconds", type=int, choices=range(1, 121), default=5)
    parser.add_argument("--native", action="store_true", help="Compare disabled and enabled sharing with identical RSU packets")
    args = parser.parse_args()
    sys.path.insert(0, "/lab")
    from tools.fixtures import fixtures, native_fixtures

    payload = next(frame for _, label, frame in fixtures() if label == "cam")
    async with aiohttp.ClientSession() as http:
        _, token = await lab_auth(http)
        socket = await Socket.open(http, token)
        if args.native:
            entry_id = await prepare(http, token, socket)
            await set_lab_topic(http, token, socket, entry_id, NATIVE_TOPIC)
            payload = next(frame for _, label, frame in native_fixtures() if label == "rsu")
            await socket.call("subscribe_events", event_type="state_changed")
            try:
                for sharing in (False, True):
                    for rate in args.rate or (1, 10, 50):
                        print(json.dumps(await measure(socket, payload, rate, args.seconds,
                                                       topic=NATIVE_TOPIC, sharing=sharing)), flush=True)
            finally:
                await socket.call("its_g5/configure", settings={"native_map_enabled": False})
                await set_lab_topic(http, token, socket, entry_id, LAB_TOPIC)
        else:
            for rate in args.rate or (1, 10, 50):
                print(json.dumps(await measure(socket, payload, rate, args.seconds)), flush=True)
        await socket.close()
    print(f"SQLite main file: {Path('/config/its_g5/archive.sqlite3').stat().st_size} bytes")


if __name__ == "__main__":
    asyncio.run(main())
