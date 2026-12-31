"""Regression checks for validation and byte-faithful output helpers."""
import json
import struct

import pytest

from custom_components.its_g5.exports import encode_json, encode_pcap
from custom_components.its_g5.settings import normalize_settings, receiver_for


def test_private_binary_topic_patterns():
    assert receiver_for("lab/its/+/packet", "lab/its/receiver-A/packet") == "receiver-A"
    assert receiver_for("lab/its/+/packet", "lab/its/receiver-A/status") is None
    assert receiver_for("lab/its/+/packet", "lab/its/command/packet") is None
    with pytest.raises(ValueError, match="overlapping_topics"):
        normalize_settings({}, {"packet_topic": "lab/+/front/packet", "status_topic": "lab/its/+/packet"})
    for pattern in ("its/+/set", "$share/team/its/+/packet", "its/+/+/", "its/+/packet/#"):
        with pytest.raises(ValueError, match="invalid_topic"):
            normalize_settings({}, {"packet_topic": pattern})


def test_retention_and_tile_settings():
    settings = normalize_settings({}, {
        "retention_days": None,
        "tile_url": "https://example.invalid/{z}/{x}/{y}.png",
        "tile_attribution": "Example tiles",
        "notify_rules": [{"destination": "persistent_notification"}],
    })
    assert settings["retention_days"] is None
    assert settings["notify_rules"][0]["enabled"] is False
    assert settings["notify_rules"][0]["cooldown_seconds"] == 60
    with pytest.raises(ValueError, match="invalid_tiles"):
        normalize_settings(settings, {"tile_attribution": ""})


def test_builtin_tiles_default_and_grid_preference():
    legacy = {"tile_url": "", "tile_attribution": ""}
    assert normalize_settings({}, {})["use_default_tiles"] is True
    assert normalize_settings(legacy, {})["use_default_tiles"] is True
    grid = normalize_settings(legacy, {"use_default_tiles": False})
    assert normalize_settings(grid, {"retention_days": 10})["use_default_tiles"] is False
    with pytest.raises(ValueError, match="invalid_tiles"):
        normalize_settings(grid, {"use_default_tiles": "false"})


def test_explorer_access_defaults_to_administrators_and_validates_roles():
    assert normalize_settings({}, {})["explorer_access"] == "administrators"
    viewer = normalize_settings({}, {"explorer_access": "all_users"})
    assert normalize_settings(viewer, {"retention_days": 10})["explorer_access"] == "all_users"
    for role in ("guest", True, None, []):
        with pytest.raises(ValueError, match="invalid_settings"):
            normalize_settings({}, {"explorer_access": role})


def test_pcap_preserves_slice_and_reception_time():
    record = {
        "payload": b"metadata\x00\x01\x02suffix", "link_type": 105,
        "frame_offset": 8, "frame_length": 3, "received_us": 1745646900123456,
    }
    encoded = encode_pcap([record])
    assert struct.unpack_from("<IHHIIII", encoded) == (0xA1B2C3D4, 2, 4, 0, 0, 1048576, 105)
    assert struct.unpack_from("<IIII", encoded, 24) == (1745646900, 123456, 3, 3)
    assert encoded[40:] == b"\x00\x01\x02"
    with pytest.raises(ValueError, match="same validated link type"):
        encode_pcap([record, {**record, "link_type": 1}])
    with pytest.raises(ValueError, match="frame extent"):
        encode_pcap([{**record, "frame_length": 99}])


def test_json_retains_large_integers_and_unknown_values():
    value = {"integer": 2**64 - 1, "decoded": None, "bits": {"hex": "01", "length": 1}}
    assert json.loads(encode_json([value]))["packets"] == [value]
