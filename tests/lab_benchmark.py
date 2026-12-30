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
from lab_smoke import Socket, eventually, lab_auth
from paho.mqtt import client as mqtt


def send_frames(receiver, payload, rate, count):
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    client.connect("broker", 1883)
    client.loop_start()
    started = time.monotonic()
    try:
        for index in range(count):
            delay = started + index / rate - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            client.publish(f"lab/its/{receiver}/packet", payload, qos=0).wait_for_publish(5)
    finally:
        client.disconnect()
        client.loop_stop()
    return time.monotonic() - started


def percentile_95(samples):
    if len(samples) < 2:
        return samples[0]
    return statistics.quantiles(samples, n=20, method="inclusive")[18]


async def measure(socket, payload, rate, seconds):
    count = rate * seconds
    started_us = time.time_ns() // 1000
    receiver = f"bench-{started_us}"
    filters = {"receiver": receiver, "start_us": started_us}
    baseline = await socket.call("its_g5/status")
    task = asyncio.create_task(asyncio.to_thread(send_frames, receiver, payload, rate, count))
    max_observation_lag = 0.0
    seen = set()
    raw_latency = []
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
    return {
        "target_packets_per_second": rate,
        "committed": len(seen), "dropped": dropped,
        "publisher_elapsed_seconds": round(duration, 2),
        "list_round_trip_p95_ms": round(percentile_95(raw_latency), 2),
        "max_first_query_visibility_lag_ms": round(max_observation_lag, 2),
        "max_sampled_pending_rows": pending,
        "queue_high_water": counters.get("queue_high_water", 0),
        "database_plus_wal_delta_bytes": measured_bytes,
    }


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rate", type=int, choices=(1, 10, 50), action="append")
    parser.add_argument("--seconds", type=int, choices=range(1, 121), default=5)
    args = parser.parse_args()
    sys.path.insert(0, "/lab")
    from tools.fixtures import fixtures

    payload = next(frame for _, label, frame in fixtures() if label == "cam")
    async with aiohttp.ClientSession() as http:
        _, token = await lab_auth(http)
        socket = await Socket.open(http, token)
        for rate in args.rate or (1, 10, 50):
            print(json.dumps(await measure(socket, payload, rate, args.seconds)), flush=True)
        await socket.close()
    print(f"SQLite main file: {Path('/config/its_g5/archive.sqlite3').stat().st_size} bytes")


if __name__ == "__main__":
    asyncio.run(main())
