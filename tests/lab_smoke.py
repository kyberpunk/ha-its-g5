"""Docker-only smoke test. Run inside the isolated HA container provided by Compose."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import secrets
import struct
import sys
import time
from pathlib import Path

import aiohttp
from paho.mqtt import client as mqtt

BASE_URL = "http://127.0.0.1:8123"
SESSION = Path("/config/.its_g5_lab_session.json")
WRONG_FRAME = b"\x00\xff\x00bad"


class CommandFailed(AssertionError):
    def __init__(self, kind, result):
        super().__init__(kind, result)
        self.code = result["error"]["code"]


class Socket:
    def __init__(self, socket):
        self.socket = socket
        self.sequence = 0
        self.events = []

    @classmethod
    async def open(cls, http, token):
        socket = await http.ws_connect(f"{BASE_URL}/api/websocket")
        assert (await socket.receive_json())["type"] == "auth_required"
        await socket.send_json({"type": "auth", "access_token": token})
        reply = await socket.receive_json()
        assert reply["type"] == "auth_ok", reply
        return cls(socket)

    async def call(self, kind, expected_error=None, **data):
        self.sequence += 1
        await self.socket.send_json({"id": self.sequence, "type": kind, **data})
        while True:
            result = await self.socket.receive_json(timeout=30)
            if result["type"] == "event":
                self.events.append(result["event"])
            if result.get("id") != self.sequence or result["type"] != "result":
                continue
            if expected_error:
                assert not result["success"] and result["error"]["code"] == expected_error, (kind, result)
                return None
            if not result["success"]:
                raise CommandFailed(kind, result)
            return result.get("result")

    async def close(self):
        await self.socket.close()


async def http_json(http, method, path, *, token=None, expected=200, **args):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    async with http.request(method, f"{BASE_URL}{path}", headers=headers, **args) as response:
        assert response.status == expected, (method, path, response.status, await response.text())
        return await response.json()


async def authorize(http, username, password):
    redirect = f"{BASE_URL}/?auth_callback=1"
    flow = await http_json(http, "POST", "/auth/login_flow", json={
        "client_id": BASE_URL, "redirect_uri": redirect, "handler": ["homeassistant", None],
    })
    result = await http_json(http, "POST", f"/auth/login_flow/{flow['flow_id']}", json={
        "client_id": BASE_URL, "username": username, "password": password,
    })
    assert result["type"] == "create_entry", result.get("errors", result["type"])
    return await http_json(http, "POST", "/auth/token", data={
        "grant_type": "authorization_code", "code": result["result"], "client_id": BASE_URL,
    })


async def lab_auth(http):
    if SESSION.exists():
        session = json.loads(SESSION.read_text())
        owner = await authorize(http, "lab-owner", session["owner_password"])
        return session, owner["access_token"]

    onboarding = await http_json(http, "GET", "/api/onboarding")
    assert not any(step["done"] for step in onboarding), "Use a fresh dedicated lab volume."
    session = {"owner_password": secrets.token_hex(18), "member_password": secrets.token_hex(18)}
    result = await http_json(http, "POST", "/api/onboarding/users", json={
        "name": "ITS-G5 lab owner", "username": "lab-owner", "password": session["owner_password"],
        "client_id": BASE_URL, "language": "en",
    })
    owner = await http_json(http, "POST", "/auth/token", data={
        "grant_type": "authorization_code", "code": result["auth_code"], "client_id": BASE_URL,
    })
    token = owner["access_token"]
    # Complete browser onboarding without activating optional services in core_config.
    socket = await Socket.open(http, token)
    user = await socket.call("config/auth/create", name="ITS-G5 lab viewer", group_ids=["system-users"])
    await socket.call(
        "config/auth_provider/homeassistant/create", user_id=user["user"]["id"],
        username="lab-viewer", password=session["member_password"],
    )
    await socket.close()
    await asyncio.to_thread(_save_session, session)
    return session, token


def _save_session(session):
    with open(SESSION, "x", opener=lambda path, flags: os.open(path, flags, 0o600)) as file:
        json.dump(session, file)


async def flow_start(http, token, domain):
    return await http_json(http, "POST", "/api/config/config_entries/flow", token=token, json={"handler": domain})


async def flow_finish(http, token, flow, settings):
    return await http_json(
        http, "POST", f"/api/config/config_entries/flow/{flow['flow_id']}", token=token, json=settings,
    )


async def prepare(http, token, socket):
    entries = await http_json(http, "GET", "/api/config/config_entries/entry", token=token)
    domains = {item["domain"]: item for item in entries}
    settings = {
        "packet_topic": "lab/its/+/packet", "status_topic": "lab/its/+/status",
        "receivers": "", "retention_days": 0, "reserve_mb": 1,
    }
    if "its_g5" not in domains and "mqtt" not in domains:
        flow = await flow_start(http, token, "its_g5")
        missing = await flow_finish(http, token, flow, settings)
        assert missing["errors"] == {"base": "mqtt_unavailable"}, missing
    if "mqtt" not in domains:
        flow = await flow_start(http, token, "mqtt")
        result = await flow_finish(http, token, flow, {
            "broker": "broker", "port": 1883, "other_settings": {"set_client_cert": False, "set_ca_cert": "off"},
        })
        assert result["type"] == "create_entry", result
    if "its_g5" not in domains:
        flow = await flow_start(http, token, "its_g5")
        overlap = await flow_finish(http, token, flow, {**settings, "status_topic": "lab/+/front/packet"})
        assert overlap["errors"] == {"base": "overlapping_topics"}, overlap
        result = await flow_finish(http, token, flow, settings)
        assert result["type"] == "create_entry", result
        print("Config flow passed missing MQTT and overlap checks.")
    status = await eventually(
        lambda: socket.call("its_g5/status"), lambda result: result["mqtt_subscribed"],
        timeout=90, ignore_errors={"unknown_command", "unavailable"},
    )
    assert status["settings"]["packet_topic"] == settings["packet_topic"], status
    await socket.call("its_g5/configure", settings={"reserve_mb": 1, "retention_days": None, "notify_rules": []})
    entries = await http_json(http, "GET", "/api/config/config_entries/entry", token=token)
    return next(item["entry_id"] for item in entries if item["domain"] == "its_g5")


def publish(messages):
    sender = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    sender.connect("broker", 1883)
    sender.loop_start()
    try:
        for topic, data, retain in messages:
            sender.publish(topic, data, qos=0, retain=retain).wait_for_publish(5)
    finally:
        sender.disconnect()
        sender.loop_stop()


async def eventually(call, check, timeout=30, ignore_errors=()):
    deadline = time.monotonic() + timeout
    reply = None
    while time.monotonic() < deadline:
        try:
            reply = await call()
        except CommandFailed as error:
            if error.code not in ignore_errors:
                raise
            reply = error.code
        else:
            if check(reply):
                return reply
        await asyncio.sleep(.2)
    raise AssertionError(f"Timed out waiting for expected result: {str(reply)[:600]}")


async def get_export(http, socket, packet_ids, export_format):
    ticket = await socket.call("its_g5/download", packet_ids=packet_ids, format=export_format)
    async with http.get(f"{BASE_URL}{ticket['url']}") as response:
        assert response.status == 200, (export_format, response.status, await response.text())
        payload = await response.read()
        assert response.headers["Cache-Control"] == "no-store"
    async with http.get(f"{BASE_URL}{ticket['url']}") as response:
        assert response.status == 404, response.status
    return payload


async def exercise(http, token, owner, session, entry_id):
    sys.path.insert(0, "/lab")
    from tools.fixtures import fixtures

    run = secrets.token_hex(4)
    receivers = [f"front-{run}", f"rear-{run}"]
    started = time.time_ns() // 1000
    frames = fixtures()
    expected = []
    messages = []
    origin = {}
    for original_receiver, label, frame in frames:
        origin.setdefault(original_receiver, receivers[len(origin)] if len(origin) < 2 else receivers[0])
        receiver = origin[original_receiver]
        if label in {"cam", "denm", "mapem", "spatem", "srem", "ssem"}:
            message_type = label.upper()
        elif label in {"signed-digest", "signed-certificate", "duplicate"}:
            message_type = "CAM"
        else:
            message_type = None
        messages.append((f"lab/its/{receiver}/packet", frame, False))
        expected.append((receiver, frame, message_type))
    messages.extend([
        (f"lab/its/{receivers[0]}/status", b"online", True),
        (f"lab/its/{receivers[1]}/status", b"offline", True),
        ("its/must-ignore/packet", WRONG_FRAME, False),
    ])

    response = await owner.call("its_g5/subscribe")
    assert response is None
    await asyncio.to_thread(publish, messages)
    filters = {"start_us": started}
    query = await eventually(
        lambda: owner.call("its_g5/list", filters=filters),
        lambda result: len(result["items"]) >= len(expected)
        and all(row["state"] != "pending" for row in result["items"]),
    )
    rows = query["items"]
    assert len(rows) == len(expected), rows
    samples = {}
    for row, (receiver, raw, message_type) in zip(reversed(rows), expected, strict=True):
        assert row["receiver"] == receiver, row
        assert row["message_type"] == message_type, (row, message_type)
        assert row["byte_length"] == len(raw), row
        assert await get_export(http, owner, [row["id"]], "raw") == raw
        samples[row["id"]] = raw
    malformed = next(row for row in rows if row["state"] == "malformed")
    cam = next(row for row in rows if row["message_type"] == "CAM")
    signed = [row for row in rows if row["security"] == "signed_unverified"]
    assert signed, rows
    detail = await owner.call("its_g5/detail", packet_id=cam["id"])
    assert detail["tree"] and detail["locations"], detail
    exported = await get_export(http, owner, [cam["id"]], "json")
    assert b"9007199254740993" in exported

    def browser_integer(value):
        return value if abs(int(value)) > 2**53 - 1 else int(value)

    decoded = json.loads(exported, parse_int=browser_integer)["packets"][0]
    assert decoded["tree"] == detail["tree"] and decoded["timestamp_source"] == detail["timestamp_source"]

    pcap = await get_export(http, owner, [cam["id"]], "pcap")
    assert struct.unpack_from("<IHHIIII", pcap) == (0xA1B2C3D4, 2, 4, 0, 0, 1048576, 105)
    seconds, micros, wire_length, capture_length = struct.unpack_from("<IIII", pcap, 24)
    assert seconds * 1_000_000 + micros == cam["received_us"]
    assert wire_length == capture_length == len(samples[cam["id"]])
    assert pcap[40:] == samples[cam["id"]]
    all_pcap = await get_export(http, owner, [row["id"] for row in rows if row["message_type"]], "pcap")
    await asyncio.to_thread(Path("/tmp/its-g5-lab.pcap").write_bytes, all_pcap)

    newest = await owner.call("its_g5/list", filters=filters, limit=2)
    older = await owner.call("its_g5/list", filters=filters, limit=2, cursor=newest["cursor"])
    assert [row["id"] for row in newest["items"] + older["items"]] == [row["id"] for row in rows[:4]]
    groups = await owner.call("its_g5/groups", filters=filters)
    assert sum(group["count"] for group in groups["items"]) == len(rows), groups
    now = await owner.call("its_g5/map", filters=filters)
    observations = await owner.call("its_g5/map", filters=filters, mode="observations", bounds=[-180, -90, 180, 90])
    assert observations["items"] and now["items"], (observations, now)
    spatem = next(row for row in rows if row["message_type"] == "SPATEM")
    mapem = next(row for row in rows if row["message_type"] == "MAPEM")
    spatem_detail = await owner.call("its_g5/detail", packet_id=spatem["id"])
    assert any(point.get("derived") and point["source_packet_id"] == mapem["id"]
               for point in spatem_detail["locations"]), spatem_detail
    stations = await owner.call("its_g5/stations", filters=filters)
    assert stations["items"], stations
    statuses = await eventually(
        lambda: owner.call("its_g5/status"),
        lambda result: {item["status"] for item in result["receivers"] if item["id"] in receivers}
        == {"online", "offline"},
    )
    assert all(item["received_count"] for item in statuses["receivers"] if item["id"] in receivers)
    assert {"kind": "packets"} in owner.events
    states = await owner.call("get_states")
    for receiver, value in zip(receivers, ("online", "offline"), strict=True):
        prefix = f"sensor.{receiver.replace('-', '_')}"
        assert any(item["entity_id"].startswith(prefix) and item["state"] == value for item in states), states

    destinations = await owner.call("its_g5/destinations")
    assert any(item["id"] == "persistent_notification" for item in destinations["items"])
    result = await owner.call("its_g5/notify", packet_id=malformed["id"], destination="persistent_notification")
    assert result == {"called": True}
    await owner.call("its_g5/notify", packet_id=cam["id"], destination="notify.unconfigured", expected_error="ha_error")
    notices = await owner.call("persistent_notification/get")
    assert any("Open packet" in notice["message"] for notice in notices), notices
    await owner.call("its_g5/configure", settings={"notify_rules": [{
        "enabled": True, "destination": "persistent_notification", "cooldown_seconds": 60,
    }]})
    await asyncio.to_thread(publish, [(f"lab/its/{receivers[0]}/packet", WRONG_FRAME, True)])
    await eventually(
        lambda: owner.call("its_g5/list", filters=filters),
        lambda response: len(response["items"]) == len(rows) + 1,
    )
    assert not (await owner.call("its_g5/status"))["counters"].get("notifications_called")

    member_token = (await authorize(http, "lab-viewer", session["member_password"]))["access_token"]
    member = await Socket.open(http, member_token)
    for command, args in (
        ("list", {}), ("detail", {"packet_id": cam["id"]}), ("status", {}),
        ("configure", {"settings": {"reserve_mb": 1}}), ("subscribe", {}),
        ("download", {"packet_ids": [cam["id"]], "format": "raw"}),
    ):
        await member.call(f"its_g5/{command}", expected_error="unauthorized", **args)
    await member.close()
    async with http.get(f"{BASE_URL}/api/its_g5/download/no-token") as response:
        assert response.status == 401, response.status

    free_mb = statuses["free_bytes"] // 1048576
    if free_mb < 1048576:
        await owner.call("its_g5/configure", settings={"reserve_mb": free_mb + 1})
        await eventually(lambda: owner.call("its_g5/status"), lambda result: not result["recording"])
        assert (await owner.call("its_g5/detail", packet_id=cam["id"]))["id"] == cam["id"]
        await asyncio.to_thread(publish, [(f"lab/its/{receivers[0]}/packet", WRONG_FRAME, False)])
        await eventually(
            lambda: owner.call("its_g5/status"),
            lambda result: result["counters"].get("dropped_paused", 0) >= 1,
        )
        await owner.call("its_g5/configure", settings={"reserve_mb": 1})
        await eventually(lambda: owner.call("its_g5/status"), lambda result: result["recording"])
        print("Disk reserve pause, read continuity and recovery passed.")

    await http_json(http, "POST", f"/api/config/config_entries/entry/{entry_id}/reload", token=token)
    await eventually(
        lambda: owner.call("its_g5/status"),
        lambda result: result["counters"].get("ignored_retained", 0) >= 1,
    )
    assert (await owner.call("its_g5/list", filters=filters))["items"][1:] == rows
    assert await get_export(http, owner, [cam["id"]], "raw") == samples[cam["id"]]
    await asyncio.to_thread(publish, [(f"lab/its/{receivers[0]}/packet", WRONG_FRAME, False)])
    received = await eventually(
        lambda: owner.call("its_g5/list", filters=filters),
        lambda response: len(response["items"]) >= len(rows) + 2,
    )
    assert len(received["items"]) == len(rows) + 2
    exact = {"start_us": received["items"][0]["received_us"], "end_us": received["items"][0]["received_us"] + 1}
    delete_preview = await owner.call("its_g5/delete", **exact)
    deleted = await owner.call("its_g5/delete", confirm=True, preview_token=delete_preview["preview_token"], **exact)
    assert delete_preview["count"] == deleted["deleted"] == 1
    await owner.call("its_g5/detail", packet_id=received["items"][0]["id"], expected_error="not_found")
    await owner.call("its_g5/configure", settings={"notify_rules": []})
    session["restart_sample"] = {"id": cam["id"], "raw_hex": samples[cam["id"]].hex()}
    SESSION.write_text(json.dumps(session))
    print(f"Docker smoke passed for {len(rows)} binary receptions, archive queries, exports, notifications, permissions, reload and deletion.")


async def broker_state_check(owner, connected):
    await eventually(
        lambda: owner.call("its_g5/status"),
        lambda status: (status.get("mqtt_connected") is connected
                        and (not connected or status.get("mqtt_subscribed"))),
        timeout=45,
    )
    if not connected:
        print("Home Assistant detected MQTT broker loss.")
        return
    began = time.time_ns() // 1000
    await asyncio.to_thread(publish, [("lab/its/reconnect-check/packet", WRONG_FRAME, False)])
    received = await eventually(
        lambda: owner.call("its_g5/list", filters={"receiver": "reconnect-check", "start_us": began}),
        lambda result: len(result["items"]) == 1,
    )
    assert received["items"][0]["byte_length"] == len(WRONG_FRAME)
    print("New binary traffic arrived after MQTT broker restart.")


def check_rule_gate():
    sys.path.insert(0, "/lab")
    from custom_components.its_g5.notifications import RuleGate
    from custom_components.its_g5.settings import normalize_settings

    rules = normalize_settings({}, {"notify_rules": [{
        "enabled": True, "destination": "persistent_notification", "cooldown_seconds": 10,
        "message_types": ["DENM"], "station_id": 42,
    }, {
        "enabled": True, "destination": "persistent_notification", "cooldown_seconds": 10,
        "message_types": ["DENM"],
    }]})["notify_rules"]
    gate = RuleGate()
    row = {"receiver": "test"}
    result = {"message_type": "DENM", "station_id": 42, "references": [
        {"kind": "denm_action", "originating_station_id": 42, "sequence_number": 1},
    ]}
    assert gate.select(rules, row, {**result, "message_type": "CAM"}, now=0) == ([], 0)
    assert gate.select(rules, row, result, now=0) == (["persistent_notification"], 1)
    assert gate.select(rules, row, result, now=1) == ([], 2)
    assert gate.select(rules, row, result, now=10) == (["persistent_notification"], 1)


async def restart_check(http, owner):
    session = json.loads(SESSION.read_text())
    sample = session["restart_sample"]
    await eventually(lambda: owner.call("its_g5/status"), bool, ignore_errors={"unknown_command", "unavailable"})
    assert await get_export(http, owner, [sample["id"]], "raw") == bytes.fromhex(sample["raw_hex"])
    await owner.call("its_g5/detail", packet_id=sample["id"])
    print("Original bytes and immutable packet ID survived Home Assistant restart.")


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--setup-only", action="store_true")
    parser.add_argument("--check-restart", action="store_true")
    parser.add_argument("--broker-state", choices=("up", "down"))
    args = parser.parse_args()
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=70)) as http:
        session, token = await lab_auth(http)
        owner = await Socket.open(http, token)
        if args.broker_state:
            await broker_state_check(owner, args.broker_state == "up")
        elif args.check_restart:
            await restart_check(http, owner)
        else:
            entry_id = await prepare(http, token, owner)
            if not args.setup_only:
                check_rule_gate()
                await exercise(http, token, owner, session, entry_id)
        await owner.close()


if __name__ == "__main__":
    asyncio.run(main())
