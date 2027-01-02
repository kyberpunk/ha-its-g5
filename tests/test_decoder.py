"""Decoder tests for original synthetic ITS-G5 frames."""
import json
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from struct import pack
from zlib import crc32

import pytest
from pycrate_asn1dir.ITS_CAM_2 import CAM_PDU_Descriptions
from pycrate_asn1dir.ITS_IS import MAPEM_PDU_Descriptions

from custom_components.its_g5.decoder import decode
from tools.fixtures import (
    LLC,
    _cam,
    MAC_QOS,
    STATION,
    common_payload,
    fixtures,
    frame,
    security_frame,
)


@pytest.fixture(scope="module")
def samples():
    return {label: payload for _, label, payload in fixtures()}


def _index_tree(nodes):
    flattened = {}
    for node in nodes:
        flattened[node["path"]] = node
        flattened.update(_index_tree(node.get("children", [])))
    return flattened


def _facilities_payload(frame_bytes):
    # The synthetic fixture uses a 26-byte QoS header, an 8-byte LLC header,
    # 40 bytes of single-hop GeoNetworking headers and a 4-byte BTP-B header.
    return frame_bytes[78:]


@pytest.mark.parametrize("kind", ["cam", "denm", "mapem", "spatem", "srem", "ssem"])
def test_facilities_types_and_byte_extents(samples, kind):
    payload = samples[kind]
    result = decode(payload)
    assert result["state"] == "complete"
    assert result["message_type"] == kind.upper()
    assert result["protocol_version"] == 2
    assert result["security"] == "unsigned"
    assert result["link_type"] == 105
    assert result["frame_offset"] == 0
    assert result["frame_length"] == len(payload)
    assert json.loads(json.dumps(result, allow_nan=False)) == result


def test_map_event_and_requestor_provenance(samples):
    cam = decode(samples["cam"])
    assert cam["station_id"] == STATION
    assert cam["station_type"] == 6
    assert cam["locations"] == [{"role": "station", "latitude": 50.1234567, "longitude": 14.456789}]
    assert cam["references"] == [
        {"kind": "cam_heading", "degrees": 81.0},
        {"kind": "cam_motion", "speed_cms": 650, "drive_direction": "forward"},
    ]
    denm = decode(samples["denm"])
    assert denm["locations"][0]["role"] == "event"
    assert denm["references"] == [{
        "kind": "denm_action", "originating_station_id": STATION + 1, "sequence_number": 77,
        "detection_time": 700000000000, "reference_time": 700000004000, "validity_duration": 120,
        "termination": None, "cause_code": 3, "subcause_code": 1,
    }]
    mapem = decode(samples["mapem"])
    assert mapem["locations"][0] == {"role": "intersection", "region": 3, "intersection_id": 2501,
                                     "revision": 4, "index": 0, "latitude": 50.1234567, "longitude": 14.456789}
    spat = decode(samples["spatem"])
    assert spat["locations"] == []
    assert spat["references"] == [{"kind": "intersection", "region": 3, "intersection_id": 2501,
                                     "revision": 4, "signal_groups": [1], "signal_clock": {"status": [0, 16]},
                                     "signal_states": [{"group": 1, "phase": "protected-Movement-Allowed",
                                                        "timing": {"reason": "missing_clock"}}]}]
    srem = decode(samples["srem"])
    assert srem["locations"][0]["role"] == "station"
    ssem = decode(samples["ssem"])
    for received in (srem, ssem):
        assert received["references"][-1] == {"kind": "signal_request", "intersection_id": 2501,
                                                 "region": 3, "request_id": 7}


def test_deep_map_and_priority_fields_keep_schema_names_choices_and_units(samples):
    nodes = _index_tree(decode(samples["mapem"])["tree"])
    lane = "facilities.map.intersections.0.laneSet.0"
    bits = nodes[f"{lane}.laneAttributes.directionalUse"]
    assert bits["value"] == {"bits": "10", "bit_length": 2}
    assert bits["interpretation"] == "ingressPath"
    assert nodes[f"{lane}.nodeList"]["value"] == "nodes"
    assert nodes[f"{lane}.nodeList.nodes.0.delta"]["value"] == "node-XY1"
    offset = nodes[f"{lane}.nodeList.nodes.0.delta.node-XY1.y"]
    assert (offset["value"], offset["interpretation"], offset["unit"]) == (400, "4", "m")
    assert nodes[f"{lane}.connectsTo.0.signalGroup"]["value"] == 1
    nodes = _index_tree(decode(samples["spatem"])["tree"])
    phase = nodes["facilities.spat.intersections.0.states.0.state-time-speed.0.eventState"]
    assert (phase["value"], phase["interpretation"]) == (6, "protected-Movement-Allowed")
    timing = nodes["facilities.spat.intersections.0.states.0.state-time-speed.0.timing.minEndTime"]
    assert (timing["value"], timing["interpretation"], timing["unit"]) == (200, "20", "s")
    nodes = _index_tree(decode(samples["srem"])["tree"])
    assert nodes["facilities.srm.requests.0.request.inBoundLane.lane"]["value"] == 1
    nodes = _index_tree(decode(samples["ssem"])["tree"])
    assert nodes["facilities.ssm.status.0.sigStatus.0.status"]["interpretation"] == "granted"


def test_unavailable_values_are_preserved_and_excluded_from_map(samples):
    schema = CAM_PDU_Descriptions.CAM
    schema.from_uper(_facilities_payload(samples["cam"]))
    value = deepcopy(schema.get_val())
    containers = value["cam"]["camParameters"]
    containers["basicContainer"]["referencePosition"]["latitude"] = 900000001
    containers["highFrequencyContainer"][1]["speed"]["speedValue"] = 16383
    result = decode(frame(2001, schema.to_uper(value)))
    assert result["state"] == "complete"
    assert result["locations"] == []
    nodes = _index_tree(result["tree"])
    lat = nodes["facilities.cam.camParameters.basicContainer.referencePosition.latitude"]
    assert (lat["value"], lat["interpretation"], lat["unit"]) == (900000001, "Unavailable", None)
    speed = nodes["facilities.cam.camParameters.highFrequencyContainer.basicVehicleContainerHighFrequency.speed.speedValue"]
    assert (speed["value"], speed["interpretation"], speed["unit"]) == (16383, "Unavailable", None)


@pytest.mark.parametrize("label,signer", [("signed-digest", "digest"), ("signed-certificate", "certificate")])
def test_signer_signature_and_exact_large_integer(samples, label, signer):
    result = decode(samples[label])
    assert result["state"] == "complete"
    assert result["security"] == "signed_unverified"
    nodes = _index_tree(result["tree"])
    assert nodes["security.content.signedData.signer"]["value"] == signer
    assert nodes["security.content.signedData.signature.ecdsaNistP256Signature.sSig"]["value"] == "22" * 32
    generation = nodes["security.content.signedData.tbsData.headerInfo.generationTime"]
    assert generation["value"] == 9007199254740993
    assert generation["interpretation"] == "9007199254740993"
    assert '"value": 9007199254740993' in json.dumps(result)


def test_encrypted_and_absent_signed_plaintext(samples):
    encrypted = security_frame(("encryptedData", {
        "recipients": [("pskRecipInfo", bytes(8))],
        "ciphertext": ("aes128ccm", {"nonce": bytes(12), "ccmCiphertext": b"ciphertext"}),
    }))
    result = decode(encrypted)
    assert (result["state"], result["error"], result["security"]) == ("partial", "encrypted_content", "unsupported")
    assert result["message_type"] is None
    absent = security_frame(("signedData", {
        "hashId": "sha256", "tbsData": {"payload": {}, "headerInfo": {"psid": 36}},
        "signer": ("self", 0), "signature": ("ecdsaNistP256Signature", {
            "rSig": ("x-only", bytes(32)), "sSig": bytes(32),
        }),
    }))
    result = decode(absent)
    assert (result["state"], result["error"], result["security"]) == ("partial", "signed_payload_unavailable", "signed_unverified")
    assert result["message_type"] is None
    wrapped = security_frame(("unsecuredData", common_payload(2001, _facilities_payload(samples["cam"]))))
    version_offset = len(MAC_QOS) + len(LLC) + 4
    unsupported = wrapped[:version_offset] + b"\x04" + wrapped[version_offset + 1:]
    assert decode(unsupported)["error"] == "unsupported_security_version"


def test_mac_variants_and_rejection_without_searching_for_llc(samples):
    facilities = _facilities_payload(samples["cam"])
    no_qos = b"\x08\x00" + MAC_QOS[2:24]
    assert decode(frame(2001, facilities, mac=no_qos))["state"] == "complete"
    four_addresses = b"\x88\x83" + MAC_QOS[2:24] + b"\x02" * 6 + b"\x00" * 6
    assert decode(frame(2001, facilities, mac=four_addresses))["state"] == "complete"
    assert decode(frame(2001, facilities, mac=MAC_QOS + LLC[:2]))["error"] == "unsupported_llc_protocol"
    protected = b"\x88\x40" + MAC_QOS[2:]
    assert decode(frame(2001, facilities, mac=protected))["error"] == "protected_mac_payload"
    aggregated = MAC_QOS[:-2] + b"\x80\x00"
    assert decode(frame(2001, facilities, mac=aggregated))["error"] == "unsupported_amsdu"
    fragmented = b"\x88\x04" + MAC_QOS[2:]
    assert decode(frame(2001, facilities, mac=fragmented))["error"] == "fragmented_mac_payload"


def test_truncation_protocol_mismatch_and_unexpected_trailers(samples):
    payload = samples["cam"]
    for byte_count in range(len(payload)):
        assert decode(payload[:byte_count])["state"] == "malformed"
    mismatch = decode(frame(2002, _facilities_payload(payload)))
    assert (mismatch["state"], mismatch["error"], mismatch["message_type"]) == ("partial", "btp_message_id_mismatch", "CAM")
    unsupported_version = decode(frame(2001, b"\x01" + _facilities_payload(payload)[1:]))
    assert unsupported_version["error"] == "unsupported_facilities_version"
    assert decode(payload + b"junk")["error"] == "unexpected_frame_trailer"
    assert decode(payload + bytes(7))["error"] == "unexpected_frame_trailer"
    assert decode(payload + bytes(9))["error"] == "unexpected_frame_trailer"
    assert decode(frame(2001, _facilities_payload(payload) + b"\x00"))["error"] == "unexpected_cam_trailer"
    fcs = pack("<I", crc32(payload))
    result = decode(payload + fcs)
    assert result["state"] == "complete" and result["frame_length"] == len(payload)
    assert _index_tree(result["tree"])["fcs"]["value"] == fcs.hex()


@pytest.mark.parametrize("kind", ["cam", "denm", "mapem", "spatem", "signed-digest"])
@pytest.mark.parametrize("trailer_length", [8, 12])
def test_capture_trailer_keeps_the_bounded_message(samples, kind, trailer_length):
    frame_bytes = samples[kind]
    trailer = bytes(range(trailer_length))
    original = decode(frame_bytes)
    result = decode(frame_bytes + trailer)
    assert (result["state"], result["error"]) == ("partial", "unrecognized_capture_trailer")
    for key in ("message_type", "station_id", "security", "locations", "references"):
        assert result[key] == original[key]
    assert result["frame_length"] == len(frame_bytes)
    assert _index_tree(result["tree"])["captureTrailer"]["value"] == trailer.hex()
    assert decode(frame_bytes + trailer, include_tree=False) == {**{key: value for key, value in result.items() if key not in {"intersection_layouts", "signal_details"}}, "tree": []}


def test_spatem_reports_the_first_phase_per_group_and_keeps_intersections_separate(samples):
    from pycrate_asn1dir.ITS_IS import SPATEM_PDU_Descriptions

    schema = SPATEM_PDU_Descriptions.SPATEM
    schema.from_uper(_facilities_payload(samples["spatem"]))
    value = deepcopy(schema.get_val())
    first, = value["spat"]["intersections"]
    first["states"][0]["state-time-speed"].append({"eventState": "stop-And-Remain"})
    first["states"].append({"signalGroup": 3, "state-time-speed": [{"eventState": "dark"}]})
    second = {**first, "id": {**first["id"], "id": 2502},
              "states": [{"signalGroup": 1, "state-time-speed": [{"eventState": "permissive-clearance"}]}]}
    value["spat"]["intersections"].append(second)
    result = decode(frame(2004, schema.to_uper(value)))
    assert result["state"] == "complete"
    assert [reference["signal_states"] for reference in result["references"]] == [
        [{"group": 1, "phase": "protected-Movement-Allowed", "timing": {"reason": "missing_clock"},
          "next_phase": "stop-And-Remain"}, {"group": 3, "phase": "dark", "timing": {"reason": "phase_unavailable"}}],
        [{"group": 1, "phase": "permissive-clearance", "timing": {"reason": "missing_timing"}}],
    ]


def test_capture_trailer_does_not_mask_invalid_facilities(samples):
    payload = _facilities_payload(samples["cam"])
    result = decode(frame(2001, payload + b"\x00") + bytes(8))
    assert (result["state"], result["error"]) == ("malformed", "unexpected_cam_trailer")


def test_unknown_asn_extension_is_kept_as_partial(samples):
    schema = MAPEM_PDU_Descriptions.MAPEM
    schema.from_uper(_facilities_payload(samples["mapem"]))
    value = deepcopy(schema.get_val())
    value["map"]["_ext_10"] = b"\x00\x01"
    payload = frame(2003, schema.to_uper(value))
    result = decode(payload)
    assert (result["state"], result["error"]) == ("partial", "unknown_asn1_extensions")
    nodes = _index_tree(result["tree"])
    extensions = [node for path, node in nodes.items() if path.startswith("facilities.map._ext_")]
    assert len(extensions) == 1 and extensions[0]["value"] == "0001"
    assert decode(payload, include_tree=False)["state"] == "partial"


def test_metadata_only_and_concurrent_reads(samples):
    payloads = list(samples.values()) * 4
    expected = [decode(payload) for payload in payloads]
    with ThreadPoolExecutor(max_workers=4) as threads:
        actual = list(threads.map(decode, payloads))
    assert actual == expected
    for payload, result in zip(payloads, actual, strict=True):
        assert decode(payload, include_tree=False) == {**{key: value for key, value in result.items() if key not in {"intersection_layouts", "signal_details"}}, "tree": []}
    assert samples["signed-digest"] == samples["duplicate"]
    assert decode(samples["unknown"])["error"] == "unsupported_btp_port"


@pytest.mark.parametrize("heading,speed,direction,degrees", [
    (0, 0, "forward", 0), (3599, 16382, "backward", 359.9),
    (3600, 16383, "unavailable", None), (3601, 650, "forward", None),
])
def test_cam_motion_and_heading_boundaries(heading, speed, direction, degrees):
    schema = CAM_PDU_Descriptions.CAM
    schema.from_uper(_cam(station_type=5))
    value = deepcopy(schema.get_val())
    vehicle = value["cam"]["camParameters"]["highFrequencyContainer"][1]
    vehicle["heading"]["headingValue"] = heading
    vehicle["speed"]["speedValue"] = speed
    vehicle["driveDirection"] = direction
    result = decode(frame(2001, schema.to_uper(value)), include_tree=False)
    assert (result["state"], result["station_type"]) == ("complete", 5)
    expected = [] if degrees is None else [{"kind": "cam_heading", "degrees": degrees}]
    assert result["references"] == [*expected, {
        "kind": "cam_motion", "speed_cms": speed, "drive_direction": direction,
    }]


def test_rsu_and_termination_without_situation(samples):
    from pycrate_asn1dir.ITS_DENM_3 import DENM_PDU_Descriptions

    rsu = decode(frame(2001, _cam(station_type=15)), include_tree=False)
    assert (rsu["state"], rsu["station_type"], rsu["references"]) == ("complete", 15, [])
    schema = DENM_PDU_Descriptions.DENM
    schema.from_uper(_facilities_payload(samples["denm"]))
    value = deepcopy(schema.get_val())
    del value["denm"]["situation"]
    value["denm"]["management"]["termination"] = "isCancellation"
    result = decode(frame(2002, schema.to_uper(value)), include_tree=False)
    action, = result["references"]
    assert (action["termination"], action["cause_code"], action["subcause_code"]) == ("isCancellation", None, None)


def test_geonetworking_beacon_without_transport_payload():
    from tools.fixtures import beacon_frame

    raw = beacon_frame()
    for trailer in (b"", bytes(8), bytes(12)):
        result = decode(raw + trailer)
        assert result["message_type"] == "BEACON"
        assert result["state"] == ("partial" if trailer else "complete")
        assert result["error"] == ("unrecognized_capture_trailer" if trailer else None)
        assert result["message_id"] is None and result["station_id"] is None
        assert result["locations"] == []
        assert result["frame_length"] == len(raw)
        fields = _index_tree(result["tree"])
        assert fields["geonetworking.common.headerSubtype"]["interpretation"] == "Beacon"
        assert "btp" not in fields
        assert decode(raw + trailer, include_tree=False) == {**result, "tree": []}

    # A no-transport header on a different GeoNetworking packet stays unsupported.
    other = bytearray(raw)
    other[39] = 0x51
    other.extend(bytes(4))
    assert decode(bytes(other))["error"] == "unsupported_transport"
