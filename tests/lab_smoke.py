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
from hashlib import sha256
from pathlib import Path

import aiohttp
from paho.mqtt import client as mqtt

BASE_URL = "http://127.0.0.1:8123"
SESSION = Path("/config/.its_g5_lab_session.json")
WRONG_FRAME = b"\x00\xff\x00bad"
LAB_TOPIC = "lab/its/+/packet"
NATIVE_TOPIC = "native-fixtures/its/+/packet"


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
        "packet_topic": LAB_TOPIC, "status_topic": "lab/its/+/status",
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
    entries = await http_json(http, "GET", "/api/config/config_entries/entry", token=token)
    entry_id = next(item["entry_id"] for item in entries if item["domain"] == "its_g5")
    assert status["settings"]["packet_topic"] in (LAB_TOPIC, NATIVE_TOPIC), status
    if status["settings"]["packet_topic"] != LAB_TOPIC or status["settings"]["explorer_access"] != "administrators":
        await set_lab_topic(http, token, socket, entry_id, LAB_TOPIC, explorer_access="administrators")
    await socket.call("its_g5/configure", settings={
        "reserve_mb": 1, "retention_days": None, "notify_rules": [], "receivers": [], "native_map_enabled": False,
    })
    return entry_id


async def set_lab_topic(http, token, owner, entry_id, topic, receivers=(), *, explorer_access=None):
    assert topic in (LAB_TOPIC, NATIVE_TOPIC)
    path = "/api/config/config_entries/options/flow"
    flow = await http_json(http, "POST", path, token=token, json={"handler": entry_id})
    result = await http_json(http, "POST", f"{path}/{flow['flow_id']}", token=token, json={
        "packet_topic": topic, "status_topic": topic.removesuffix("/packet") + "/status",
        "receivers": ", ".join(receivers), "retention_days": 0, "reserve_mb": 1,
        **({"explorer_access": explorer_access} if explorer_access else {}),
    })
    assert result["type"] == "create_entry", result
    await eventually(
        lambda: owner.call("its_g5/status"),
        lambda status: status["settings"]["packet_topic"] == topic and status["mqtt_subscribed"]
        and (explorer_access is None or status["settings"]["explorer_access"] == explorer_access),
        ignore_errors={"unavailable"}, timeout=60,
    )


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
    from tools.fixtures import beacon_frame, fixtures

    panels = await owner.call("get_panels")
    module = panels["its-g5"]["config"]["_panel_custom"]["module_url"]
    async with http.get(f"{BASE_URL}{module}") as response:
        response.raise_for_status()
        bundle = await response.read()
    assert module == f"/its_g5_assets/panel.js?v={sha256(bundle).hexdigest()[:12]}", module

    run = secrets.token_hex(4)
    receivers = [f"front-{run}", f"rear-{run}"]
    started = time.time_ns() // 1000
    frames = [(receiver, label, payload + bytes(range(12)) if label == "spatem" else payload)
              for receiver, label, payload in fixtures()]
    original_cam = next(payload for _, label, payload in frames if label == "cam")
    frames.insert(0, ("front", "cam-with-capture-trailer", original_cam + bytes(range(8))))
    frames.append(("front", "beacon", beacon_frame() + bytes(8)))
    expected = []
    messages = []
    origin = {}
    for original_receiver, label, frame in frames:
        origin.setdefault(original_receiver, receivers[len(origin)] if len(origin) < 2 else receivers[0])
        receiver = origin[original_receiver]
        if label in {"cam", "denm", "mapem", "spatem", "srem", "ssem", "beacon"}:
            message_type = label.upper()
        elif label in {"signed-digest", "signed-certificate", "duplicate", "cam-with-capture-trailer"}:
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
    beacon, = (await owner.call("its_g5/list", filters={**filters, "message_type": "BEACON"}))["items"]
    assert beacon["state"] == "partial" and beacon["error"] == "unrecognized_capture_trailer"
    beacon_detail = await owner.call("its_g5/detail", packet_id=beacon["id"])
    assert beacon_detail["message_type"] == "BEACON" and not beacon_detail["locations"]
    assert await get_export(http, owner, [beacon["id"]], "raw") == beacon_frame() + bytes(8)
    malformed = next(row for row in rows if row["state"] == "malformed")
    recovered = next(row for row in rows if row["message_type"] == "CAM" and row["error"] == "unrecognized_capture_trailer")
    assert recovered["state"] == "partial"
    assert (await get_export(http, owner, [recovered["id"]], "pcap"))[40:] == original_cam
    cam = next(row for row in rows if row["message_type"] == "CAM")
    signed = [row for row in rows if row["security"] == "signed_unverified"]
    assert signed, rows
    detail = await owner.call("its_g5/detail", packet_id=cam["id"])
    assert detail["tree"] and detail["locations"], detail
    expected_motion = {"speed_cms": 650, "heading_deg": 81, "drive_direction": "forward"}
    assert cam["cam"] == detail["cam"] == recovered["cam"] == expected_motion
    denm = next(row for row in rows if row["message_type"] == "DENM")
    event = denm["denm"]
    assert (event["cause_code"], event["subcause_code"], event["validity_s"]) == (3, 1, 120)
    assert (await owner.call("its_g5/detail", packet_id=denm["id"]))["denm"] == event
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
    assert next(point for point in observations["items"] if point["packet_id"] == cam["id"])["cam"] == expected_motion
    for page in (groups, now, observations):
        assert next(row for row in page["items"] if row["message_type"] == "DENM")["denm"] == event
    extent = await owner.call("its_g5/map", filters=filters, mode="observations", extent_only=True, limit=1)
    assert extent["items"] == [] and extent["total"] == observations["total"] and extent["extent"], extent
    spatem = next(row for row in rows if row["message_type"] == "SPATEM")
    assert (spatem["state"], spatem["error"]) == ("partial", "unrecognized_capture_trailer"), spatem
    expected_signal = [{"intersection_id": 2501, "region": 3, "index": 0, "revision": 4,
                        "clock": {"status": [0, 16]},
                        "groups": [{"group": 1, "phase": "protected-Movement-Allowed",
                                    "timing": {"reason": "missing_clock"}}]}]
    assert spatem["signal_intersections"] == expected_signal, spatem
    assert next(point for point in observations["items"] if point["packet_id"] == spatem["id"])["signal_intersections"] == expected_signal
    mapem = next(row for row in rows if row["message_type"] == "MAPEM")
    spatem_detail = await owner.call("its_g5/detail", packet_id=spatem["id"])
    assert spatem_detail["signal_intersections"] == expected_signal, spatem_detail
    assert any(point.get("derived") and point["source_packet_id"] == mapem["id"]
               for point in spatem_detail["locations"]), spatem_detail
    assert mapem["mapem"][0]["lane_count"] == 2
    layout = await owner.call("its_g5/intersection", packet_id=mapem["id"], index=0)
    assert layout["layout"]["lanes"][0]["connections"][0]["signal_group"] == 1
    assert (await owner.call("its_g5/intersection", packet_id=mapem["id"], index=0,
                            if_layout_key=layout["layout"]["layout_key"]))["unchanged"]
    await owner.call("its_g5/intersection", packet_id=mapem["id"], index=4, expected_error="invalid_input")
    signal_args = {"packet_id": spatem["id"], "index": 0, "start_us": spatem["received_us"],
                   "end_us": spatem["received_us"] + 1}
    signal, = (await owner.call("its_g5/intersection_signals", **signal_args))["items"]
    assert signal["source"]["packet_id"] == mapem["id"], signal
    await owner.call("its_g5/intersection_signals", **{**signal_args, "end_us": signal_args["end_us"] + 60_000_000},
                     expected_error="invalid_input")
    decoded_map = json.loads(await get_export(http, owner, [mapem["id"]], "json"))["packets"][0]
    assert decoded_map["intersection_layouts"][0] == layout["layout"]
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
        ("list", {}), ("map", {}), ("detail", {"packet_id": cam["id"]}), ("status", {}),
        ("configure", {"settings": {"reserve_mb": 1}}), ("subscribe", {}),
        ("download", {"packet_ids": [cam["id"]], "format": "raw"}),
    ):
        await member.call(f"its_g5/{command}", expected_error="unauthorized", **args)
    try:
        await exercise_viewer_access(http, token, owner, member, entry_id, cam["id"], samples[cam["id"]], filters, mapem["id"], signal_args)
    finally:
        await member.close()
    async with http.get(f"{BASE_URL}/api/its_g5/download/no-token") as response:
        assert response.status == 401, response.status

    free_mb = (await owner.call("its_g5/status"))["free_bytes"] // 1048576
    if free_mb < 1048576:
        await owner.call("its_g5/configure", settings={"reserve_mb": min(free_mb + 64, 1048576)})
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


async def exercise_viewer_access(http, token, owner, member, entry_id, packet_id, payload, filters, mapem_id, signal_args):
    assert "its-g5" not in await member.call("get_panels")
    await member.call("its_g5/intersection", packet_id=mapem_id, index=0, expected_error="unauthorized")
    await member.call("its_g5/intersection_signals", **signal_args, expected_error="unauthorized")
    assert "its-g5" in await owner.call("get_panels")
    await owner.call("its_g5/configure", settings={"explorer_access": "all_users"}, expected_error="invalid_input")
    await set_lab_topic(http, token, owner, entry_id, LAB_TOPIC, explorer_access="all_users")
    try:
        assert "its-g5" in await member.call("get_panels")
        for command in ("list", "groups", "stations", "map"):
            assert (await member.call(f"its_g5/{command}", filters=filters))["items"]
        assert (await member.call("its_g5/detail", packet_id=packet_id))["id"] == packet_id
        assert (await member.call("its_g5/intersection", packet_id=mapem_id, index=0))["packet_id"] == mapem_id
        assert (await member.call("its_g5/intersection_signals", **signal_args))["items"]
        status = await member.call("its_g5/status")
        assert set(status) == {"recording", "receivers", "settings"}
        assert set(status["settings"]) == {"use_default_tiles", "tile_url", "tile_attribution", "receiver_names"}
        assert await get_export(http, member, [packet_id], "raw") == payload
        assert str(json.loads(await get_export(http, member, [packet_id], "json"))["packets"][0]["id"]) == packet_id
        assert (await get_export(http, member, [packet_id], "pcap"))[40:] == payload
        for command, args in (
            ("configure", {"settings": {"reserve_mb": 1}}), ("destinations", {}),
            ("notify", {"packet_id": packet_id, "destination": "persistent_notification"}),
            ("delete", {"start_us": filters["start_us"], "end_us": time.time_ns() // 1000}),
        ):
            await member.call(f"its_g5/{command}", expected_error="unauthorized", **args)
        await member.call("its_g5/subscribe")
        await owner.call("its_g5/configure", settings={"reserve_mb": 1})
        await member.call("get_panels")
        assert {"kind": "status"} in member.events
        pending = await member.call("its_g5/download", packet_ids=[packet_id], format="raw")
    finally:
        await set_lab_topic(http, token, owner, entry_id, LAB_TOPIC, explorer_access="administrators")
    await member.call("its_g5/list", expected_error="unauthorized")
    await member.call("its_g5/intersection_signals", **signal_args, expected_error="unauthorized")
    assert "its-g5" not in await member.call("get_panels")
    member.events.clear()
    await owner.call("its_g5/configure", settings={"reserve_mb": 1})
    await member.call("get_panels")
    assert member.events == []
    async with http.get(f"{BASE_URL}{pending['url']}") as response:
        assert response.status == 403, response.status
    assert await get_export(http, owner, [packet_id], "raw") == payload
    print("Explorer role options passed viewer panel visibility, read-only access, byte exports and revocation.")


async def native_states(socket):
    states = await socket.call("get_states")
    return [state for state in states if state["entity_id"].startswith("geo_location.")
            and state["attributes"].get("source") == "its_g5"]


async def exercise_native(http, token, owner, session, entry_id, *, browser=False):
    sys.path.insert(0, "/lab")
    from tools.fixtures import STATION, native_fixtures

    run = secrets.token_hex(4)
    fixtures = {label: (f"{receiver}-{run}", data) for receiver, label, data in native_fixtures()}
    receivers = sorted({receiver for receiver, _ in fixtures.values()})
    assert len(receivers) == 2, receivers
    await set_lab_topic(http, token, owner, entry_id, NATIVE_TOPIC, receivers)
    keep_for_browser = False

    async def send(*labels):
        messages = [(NATIVE_TOPIC.replace("+", fixtures[label][0]), fixtures[label][1], False) for label in labels]
        await asyncio.to_thread(publish, messages)

    async def count(expected):
        return await eventually(lambda: native_states(owner), lambda states: len(states) == expected)

    try:
        await owner.call("its_g5/configure", settings={
            "native_map_enabled": False, "native_map_rsus": True, "native_map_intersections": True,
            "native_map_hazards": True, "native_map_mobile": False, "native_map_limit": 100,
        })
        began = time.time_ns() // 1000
        initial = ("rsu", "rsu-repeat", "mapem", "spatem", "hazard", "hazard-update", "mobile", "positionless")
        await send(*initial)
        archived = await eventually(
            lambda: owner.call("its_g5/list", filters={"start_us": began}),
            lambda result: len(result["items"]) == len(initial)
            and all(row["state"] != "pending" for row in result["items"]),
        )
        positionless = next(row for row in archived["items"] if row["message_type"] == "CAM"
                            and row["station_id"] == STATION)
        detail = await owner.call("its_g5/detail", packet_id=positionless["id"])
        assert not detail["locations"] and detail["cam"]["speed_cms"] == 650
        assert await get_export(http, owner, [detail["id"]], "raw") == fixtures["positionless"][1]
        latest = await owner.call("its_g5/map", filters={"message_type": "DENM", "start_us": began})
        assert len(latest["items"]) == 1, latest
        assert not await native_states(owner), "Archive ingestion created locations while sharing was off"
        await owner.call("its_g5/configure", settings={"native_map_enabled": True})
        states = await count(4)
        entities = {state["attributes"]["friendly_name"]: state["entity_id"] for state in states}
        assert sum("Intersection" in name for name in entities) == 2, entities
        assert sum("Roadside unit" in name for name in entities) == 1, entities
        assert {state["attributes"]["icon"] for state in states} == {"mdi:radio-tower", "mdi:directions-fork", "mdi:excavator"}
        assert all({"latitude", "longitude", "source"} <= state["attributes"].keys()
                   and not {"receiver", "raw", "packet_id", "topic"} & state["attributes"].keys() for state in states)
        member_token = (await authorize(http, "lab-viewer", session["member_password"]))["access_token"]
        member = await Socket.open(http, member_token)
        try:
            assert {state["entity_id"] for state in await native_states(member)} == set(entities.values())
            await member.call("its_g5/map", expected_error="unauthorized")
        finally:
            await member.close()

        if browser:
            keep_for_browser = True
            print(json.dumps({"receiver_suffix": run}))
            return

        original = next(state for state in states if state["attributes"]["location_type"] == "hazard")
        await send("hazard-cause")
        async def changed_hazard():
            return next(state for state in await native_states(owner) if state["entity_id"] == original["entity_id"])
        updated = await eventually(changed_hazard, lambda state: state["attributes"]["icon"] == "mdi:car-emergency")
        assert "Accident" in updated["attributes"]["friendly_name"], updated
        for key in ("latitude", "longitude"):
            assert original["attributes"][key] == updated["attributes"][key]
        await send("hazard-end", "hazard")
        cancelled = await eventually(
            lambda: owner.call("its_g5/list", filters={"message_type": "DENM", "start_us": began}),
            lambda page: any(row.get("denm", {}).get("termination") == "isCancellation" for row in page["items"]),
        )
        ended = next(row for row in cancelled["items"] if row["denm"]["termination"] == "isCancellation")
        assert (await owner.call("its_g5/detail", packet_id=ended["id"]))["denm"]["valid_until_us"] is None
        latest = await owner.call("its_g5/map", filters={"message_type": "DENM", "start_us": began})
        assert latest["items"] == [], latest
        current = await count(3)
        assert all("Intersection" in state["attributes"]["friendly_name"]
                   or "Roadside unit" in state["attributes"]["friendly_name"] for state in current)
        await http_json(http, "POST", f"/api/config/config_entries/entry/{entry_id}/reload", token=token)
        await eventually(lambda: owner.call("its_g5/status"), lambda status: status["mqtt_subscribed"],
                         ignore_errors={"unavailable"})
        await count(3)
        await owner.call("its_g5/configure", settings={"native_map_limit": 2})
        await count(2)
        await owner.call("its_g5/configure", settings={"native_map_limit": 100})
        await count(3)
        await owner.call("its_g5/configure", settings={"native_map_mobile": True}, expected_error="invalid_input")
        await owner.call("its_g5/configure", settings={"native_map_mobile": True}, confirm_mobile=True)
        assert "mdi:car" in {state["attributes"]["icon"] for state in await count(4)}
        await send("mobile-update", "mobile-other")
        await count(5)
        await owner.call("its_g5/configure", settings={"native_map_mobile": False})
        await count(3)
        await owner.call("its_g5/configure", settings={"receivers": [fixtures["rsu-repeat"][0]]})
        await count(1)
        await owner.call("its_g5/configure", settings={"receivers": receivers})
        await count(3)
        # Delete only the retained geometry packet. SPATEM alone cannot publish locations.
        geometry = next(row for row in archived["items"] if row["message_type"] == "MAPEM")
        interval = {"start_us": geometry["received_us"], "end_us": geometry["received_us"] + 1}
        preview = await owner.call("its_g5/delete", **interval)
        assert preview["count"] == 1, preview
        await owner.call("its_g5/delete", confirm=True, preview_token=preview["preview_token"], **interval)
        await count(1)
        await owner.call("its_g5/configure", settings={"native_map_enabled": False})
        await count(0)
        await owner.call("its_g5/configure", settings={"native_map_enabled": True})
        await count(1)
        await owner.call("its_g5/configure", settings={"native_map_enabled": False})
        await count(0)
        assert (await owner.call("its_g5/list", filters={"start_us": began}))["items"]
        print("Native states passed opt-in, receiver deduplication, two intersections, hazard cancellation and replay, reload, cap, deletion and regular-user visibility.")
    finally:
        if not keep_for_browser:
            await owner.call("its_g5/configure", settings={"native_map_enabled": False})
            await set_lab_topic(http, token, owner, entry_id, LAB_TOPIC)


async def exercise_replay(owner):
    from tools.fixtures import replay_frames

    receiver = f"replay-{secrets.token_hex(4)}"
    began = time.time_ns() // 1000
    frames = replay_frames()
    await asyncio.to_thread(publish, [(LAB_TOPIC.replace("+", receiver), frame, False) for frame in frames])
    page = await eventually(
        lambda: owner.call("its_g5/list", filters={"receiver": receiver, "start_us": began}),
        lambda result: len(result["items"]) == len(frames) and all(row["state"] == "complete" for row in result["items"]),
    )
    first, red, green, changed, last = reversed(page["items"])
    window = {"start_us": began, "end_us": last["received_us"] + 1, "index": 0}
    history = await owner.call("its_g5/intersection_signals", packet_id=first["id"], **window, limit=2)
    assert [row["packet_id"] for row in history["items"]] == [red["id"], green["id"]]
    assert all(row["source"]["packet_id"] == first["id"] for row in history["items"])
    follow = await owner.call("its_g5/intersection_signals", packet_id=last["id"], **window, cursor=history["cursor"])
    report, = follow["items"]
    assert report["source"]["packet_id"] == changed["id"] and report["groups"][0]["group"] == 2
    print("MQTT replay passed both entry directions, historical revision matching and stable pagination.")


async def exercise_predictions(http, owner, session):
    from tools.fixtures import _mapem, frame, timed_spatem

    receiver = f"prediction-{secrets.token_hex(4)}"
    topic = LAB_TOPIC.replace("+", receiver)
    frames = [frame(2003, _mapem()), frame(2004, timed_spatem()),
              frame(2004, timed_spatem(millisecond=11_000)), frame(2004, timed_spatem(with_timing=False))]
    await asyncio.to_thread(publish, [(topic, payload, False) for payload in frames[:3]])
    await asyncio.sleep(2.2)
    await asyncio.to_thread(publish, [(topic, frames[-1], False)])
    filters = {"receiver": receiver, "message_type": "SPATEM"}
    page = await eventually(lambda: owner.call("its_g5/list", filters=filters),
                            lambda result: len(result["items"]) == 3 and all(row["state"] == "complete" for row in result["items"]))
    missing, revised, original = page["items"]
    assert missing["received_us"] - revised["received_us"] >= 2_000_000
    start, end = original["received_us"], missing["received_us"] + 1
    window = {"packet_id": original["id"], "index": 0, "start_us": start, "end_us": end}
    history = await owner.call("its_g5/intersection_signals", **window)
    assert all(report.get("source") for report in history["items"]), history
    assert [report["groups"][0]["timing"] for report in history["items"]] == [
        {"earliest_ms": 9000, "latest_ms": 15000, "likely_ms": 12000},
        {"earliest_ms": 8000, "latest_ms": 14000, "likely_ms": 11000},
        {"reason": "missing_timing"},
    ]
    step = await owner.call("its_g5/intersection_signals", **window, direction="next",
                            cursor=[revised["received_us"], revised["id"]])
    assert step["adjacent"]["packet_id"] == missing["id"]
    details = await owner.call("its_g5/detail", packet_id=original["id"])
    assert details["signal_details"]["0"][0]["events"][0]["marks"]["confidence"] == 5
    assert await get_export(http, owner, [original["id"]], "raw") == frames[1]
    session["restart_spatem"] = {"id": original["id"], "receiver": receiver, "received_us": start,
                                 "revised": revised["id"], "missing": missing["id"], "raw_hex": frames[1].hex()}
    SESSION.write_text(json.dumps(session))
    print("Recorded SPATEM predictions passed MQTT, archive, pagination direction, and original-byte export.")


async def exercise_ivim(http, owner, session):
    from tools.fixtures import ivim_frame

    receiver = f"ivim-{secrets.token_hex(4)}"
    filters = {"receiver": receiver, "message_type": "IVIM"}
    report, cancellation = ivim_frame(timestamp=100), ivim_frame(status=2, timestamp=200)
    topic = LAB_TOPIC.replace("+", receiver)
    await asyncio.to_thread(publish, [(topic, report, False)])
    latest = await eventually(
        lambda: owner.call("its_g5/map", filters=filters),
        lambda result: len(result["items"]) == 1,
    )
    point, = latest["items"]
    assert point["role"] == "ivi_reference" and point["ivim"]["item"]["maximum"] == 80
    sign = await owner.call("its_g5/detail", packet_id=point["packet_id"])
    assert sign["ivim_detail"]["containers"][1]["parts"][0]["text"][0]["textContent"] == "Práce na silnici"
    await asyncio.to_thread(publish, [(topic, cancellation, False)])
    page = await eventually(lambda: owner.call("its_g5/list", filters=filters), lambda result: len(result["items"]) == 2)
    ended, received = page["items"]
    assert ended["ivim"]["status"] == "cancellation" and "item" not in ended["ivim"]
    assert not (await owner.call("its_g5/detail", packet_id=ended["id"]))["locations"]
    assert (await owner.call("its_g5/map", filters=filters))["items"] == []
    historical, = (await owner.call("its_g5/map", filters=filters, mode="observations"))["items"]
    assert historical["packet_id"] == received["id"] == sign["id"]
    decoded, = json.loads(await get_export(http, owner, [sign["id"]], "json"))["packets"]
    assert decoded["ivim_detail"] == sign["ivim_detail"]
    for row, raw in [(received, report), (ended, cancellation)]:
        assert await get_export(http, owner, [row["id"]], "raw") == raw
    rule = {"destination": "persistent_notification", "enabled": True, "message_types": ["IVIM"],
            "receiver": receiver, "cooldown_seconds": 60}
    await owner.call("its_g5/configure", settings={"notify_rules": [rule]})
    session["restart_ivim"] = [
        {**{key: row[key] for key in ("id", "receiver", "received_us", "topic", "ivim")}, "raw_hex": raw.hex()}
        for row, raw in [(received, report), (ended, cancellation)]
    ]
    SESSION.write_text(json.dumps(session))
    print("IVIM MQTT reports, latest and historical map queries, inspector and exports passed.")


def stage_old_ivim():
    """Stage old decoder results on disposable IVIM and SPATEM captures."""
    sys.path.insert(0, "/lab")
    from custom_components.its_g5.archive import Archive, _MIGRATIONS, _V8_DECODE_REFRESH

    session = json.loads(SESSION.read_text())
    db = Archive(Path("/config/its_g5/archive.sqlite3"))
    try:
        assert db._db.execute("PRAGMA user_version").fetchone()[0] == len(_MIGRATIONS)
        for sample in session["restart_ivim"]:
            row = db.detail(sample["id"])
            assert row["payload"].hex() == sample["raw_hex"]
            db.save_decode(row["id"], {"version": "1.0.5", "state": "unsupported",
                                      "error": "unsupported_btp_port", "security": "unsigned"})
        spat = db.detail(session["restart_spatem"]["id"])
        old = {**spat, "version": "1.0.7"}
        reference, = old["references"]
        del reference["signal_clock"]
        reference["signal_states"] = [{"group": state["group"], "phase": state["phase"]} for state in reference["signal_states"]]
        db.save_decode(spat["id"], old)
        with db._db:
            db._db.execute("DROP INDEX packets_decode_refresh")
            db._db.execute(f"CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_V8_DECODE_REFRESH}")
            db._db.execute("PRAGMA user_version = 8")
    finally:
        db.close()


async def exercise_trails(owner):
    from tools.fixtures import moving_cams

    receiver = f"trails-{secrets.token_hex(4)}"
    filters = {"receiver": receiver, "start_us": time.time_ns() // 1000}
    frames = moving_cams()
    await asyncio.to_thread(publish, [(LAB_TOPIC.replace("+", receiver), frame, False) for frame in frames])
    await eventually(
        lambda: owner.call("its_g5/list", filters=filters),
        lambda page: len(page["items"]) == len(frames) and all(row.get("cam") for row in page["items"]),
    )
    bounds = [14.4, 50.1, 14.5, 50.2]
    base = await owner.call("its_g5/map", filters=filters, bounds=bounds)
    assert "trails" not in base
    await owner.call("its_g5/map", cam_trails="yes", expected_error="invalid_format")
    extent = await owner.call("its_g5/map", filters=filters, extent_only=True, cam_trails=True)
    assert "trails" not in extent
    for mode in ("latest", "observations"):
        response = await owner.call("its_g5/map", filters=filters, bounds=bounds, mode=mode, cam_trails=True)
        assert not response["trails_truncated"]
        trail, = response["trails"]
        route, = trail["segments"]
        assert len(route) == len(frames) and trail["receiver"] == receiver, trail
        assert route[-1] == [response["items"][0][key] for key in ("latitude", "longitude")]
        assert [point[1] for point in route] == sorted(point[1] for point in route)
    request = {"packet_id": base["items"][0]["packet_id"], "start_us": filters["start_us"],
               "end_us": time.time_ns() // 1000, "limit": 2}
    history = await owner.call("its_g5/cam_trail", **request)
    assert history["cursor"] and history["receiver"] == receiver
    segments = history["segments"]
    while history["cursor"]:
        history = await owner.call("its_g5/cam_trail", **request, cursor=history["cursor"],
                                   snapshot_id=history["snapshot_id"])
        segments.extend(history["segments"])
    assert len(segments) == len(frames) - 1
    assert all(previous[-1] == following[0] for previous, following in zip(segments, segments[1:]))
    await owner.call("its_g5/cam_trail", **{**request, "start_us": request["end_us"]}, expected_error="invalid_input")
    print("Moving CAM trail passed bounded Latest and Cluster observations queries.")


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
    from custom_components.its_g5.notifications import RuleGate, preview, rule_matches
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
    ivi = {**result, "message_type": "IVIM", "references": [{"kind": "ivim", "text": "Práce na silnici"}]}
    ivi_rule = {**rules[0], "message_types": ["IVIM"]}
    assert rule_matches(ivi_rule, row, ivi) and not rule_matches(ivi_rule, row, result)
    text = preview({**row, "received_us": 10}, ivi)
    assert "Reported road information" in text and "Práce na silnici" not in text and len(text) <= 450


async def restart_check(http, owner):
    session = json.loads(SESSION.read_text())
    sample = session["restart_sample"]
    await eventually(lambda: owner.call("its_g5/status"), bool, ignore_errors={"unknown_command", "unavailable"})
    assert await get_export(http, owner, [sample["id"]], "raw") == bytes.fromhex(sample["raw_hex"])
    await owner.call("its_g5/detail", packet_id=sample["id"])
    assert not await native_states(owner)
    sign, cancellation = session["restart_ivim"]
    filters = {"receiver": sign["receiver"], "message_type": "IVIM"}
    restored = await eventually(
        lambda: owner.call("its_g5/list", filters=filters), lambda result: len(result["items"]) == 2,
    )
    for row, old in zip(restored["items"], [cancellation, sign], strict=True):
        assert all(row[key] == old[key] for key in ("id", "received_us", "receiver", "topic", "ivim"))
        assert await get_export(http, owner, [row["id"]], "raw") == bytes.fromhex(old["raw_hex"])
    point, = (await owner.call("its_g5/map", filters=filters, mode="observations"))["items"]
    assert point["packet_id"] == sign["id"]
    assert not (await owner.call("its_g5/map", filters=filters))["items"]
    status = await owner.call("its_g5/status")
    assert not status["counters"].get("notifications_called") and not status["counters"].get("notifications_suppressed")
    rule, = status["settings"]["notify_rules"]
    assert rule["enabled"] and rule["message_types"] == ["IVIM"]
    await owner.call("its_g5/configure", settings={"notify_rules": []})
    spat = session["restart_spatem"]
    restored_spat = await eventually(
        lambda: owner.call("its_g5/list", filters={"receiver": spat["receiver"], "message_type": "SPATEM"}),
        lambda result: len(result["items"]) == 3 and result["items"][-1]["version"] == "1.0.8",
    )
    original = restored_spat["items"][-1]
    assert original["id"] == spat["id"] and original["received_us"] == spat["received_us"]
    assert original["signal_intersections"][0]["groups"][0]["timing"]["likely_ms"] == 12000
    assert await get_export(http, owner, [original["id"]], "raw") == bytes.fromhex(spat["raw_hex"])
    print("Retained IVIM and SPATEM captures were reprocessed after Home Assistant restart with original bytes and IDs.")


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--setup-only", action="store_true")
    parser.add_argument("--native-browser", action="store_true", help="Keep synthetic native markers active for browser checks")
    parser.add_argument("--check-restart", action="store_true")
    parser.add_argument("--stage-old-ivim", action="store_true", help="Stage the recorded IVIM rows while lab HA is stopped")
    parser.add_argument("--broker-state", choices=("up", "down"))
    args = parser.parse_args()
    if args.stage_old_ivim:
        stage_old_ivim()
        return
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=70)) as http:
        session, token = await lab_auth(http)
        owner = await Socket.open(http, token)
        if args.broker_state:
            await broker_state_check(owner, args.broker_state == "up")
        elif args.check_restart:
            await restart_check(http, owner)
        else:
            entry_id = await prepare(http, token, owner)
            if args.native_browser:
                await exercise_native(http, token, owner, session, entry_id, browser=True)
            elif not args.setup_only:
                check_rule_gate()
                await exercise(http, token, owner, session, entry_id)
                await exercise_ivim(http, owner, session)
                await exercise_trails(owner)
                await exercise_replay(owner)
                await exercise_predictions(http, owner, session)
                await exercise_native(http, token, owner, session, entry_id)
        await owner.close()


if __name__ == "__main__":
    asyncio.run(main())
