"""Size-limited exports with original MQTT bytes and validated frame slices."""
from __future__ import annotations

import json
import struct

MAX_EXPORT_BYTES = 16 * 1024 * 1024
MAX_SELECTION = 100


def encode_pcap(rows):
    """Export a classic little-endian PCAP using HA reception timestamps."""
    link_types = {row.get("link_type") for row in rows}
    if len(link_types) != 1 or None in link_types:
        raise ValueError("Selected frames need the same validated link type. Download the original bytes instead.")
    link_type = link_types.pop()
    result = bytearray(struct.pack("<IHHIIII", 0xA1B2C3D4, 2, 4, 0, 0, 1048576, link_type))
    for row in rows:
        payload = row["payload"]
        start, length = row.get("frame_offset"), row.get("frame_length")
        if start is None or length is None or start < 0 or length <= 0 or start + length > len(payload):
            raise ValueError("A frame extent could not be validated. Download the original bytes instead.")
        seconds, microseconds = divmod(row["received_us"], 1_000_000)
        if not 0 <= seconds <= 0xFFFFFFFF:
            raise ValueError("The reception time is outside the classic PCAP range.")
        if len(result) + 16 + length > MAX_EXPORT_BYTES:
            raise ValueError("This selection exceeds the export size limit.")
        result.extend(struct.pack("<IIII", seconds, microseconds, length, length))
        result.extend(payload[start:start + length])
    return bytes(result)


def encode_json(rows):
    """Preserve decoded numeric precision in the downloadable JSON text."""
    return encode_json_value({"packets": rows}, MAX_EXPORT_BYTES)


def encode_json_value(value, max_bytes):
    """Stop encoding once the caller's remaining byte budget is exhausted."""
    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False)
    result = bytearray()
    for chunk in encoder.iterencode(value):
        result.extend(chunk.encode("utf-8"))
        if len(result) > max_bytes:
            raise ValueError("This selection exceeds the export size limit.")
    return bytes(result)
