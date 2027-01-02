"""Bounded ITS-G5 frame parsing and facilities dissection for the binary profile."""
from __future__ import annotations

from collections import Counter
from copy import deepcopy
from functools import lru_cache
from threading import Lock
from zlib import crc32

from .decoder_fields import field, group, has_unknown, project
from .ivim import project_ivim
from .mapem import intersections as mapem_intersections
from .spatem import project_spatem

DECODER_VERSION = "1.0.8"
_LINK_IEEE80211 = 105
_MAX_FRAME_BYTES = 16384
_CAPTURE_TRAILER_LENGTHS = (8, 12)
_ASN_LOCK = Lock()

# ETSI TS 103 248 port allocations with the corresponding ItsPduHeader IDs.
_SERVICES = {
    2001: (2, "CAM"),
    2002: (1, "DENM"),
    2003: (5, "MAPEM"),
    2004: (4, "SPATEM"),
    2006: (6, "IVIM"),
    2007: (9, "SREM"),
    2008: (10, "SSEM"),
}
_MESSAGE_NAMES = {message_id: name for message_id, name in _SERVICES.values()}

# ETSI EN 302 636-4-1 V1.4.1 clauses 9.7–9.8, excluding basic and common headers.
_GN_EXTENSIONS = {
    (1, 0): ("Beacon", 24),
    (2, 0): ("GeoUnicast", 48),
    (3, 0): ("GeoAnycast circle", 44),
    (3, 1): ("GeoAnycast rectangle", 44),
    (3, 2): ("GeoAnycast ellipse", 44),
    (4, 0): ("GeoBroadcast circle", 44),
    (4, 1): ("GeoBroadcast rectangle", 44),
    (4, 2): ("GeoBroadcast ellipse", 44),
    (5, 0): ("Single-hop broadcast", 28),
    (5, 1): ("Multi-hop broadcast", 28),
    (6, 0): ("Location service request", 36),
    (6, 1): ("Location service reply", 48),
}


class _FrameStop(Exception):
    def __init__(self, state, code):
        super().__init__(code)
        self.state = state
        self.code = code


def _partial(code):
    raise _FrameStop("partial", code)


def _unsupported(code):
    raise _FrameStop("unsupported", code)


def _malformed(code):
    raise _FrameStop("malformed", code)


def _slice(data, offset, length, code):
    end = offset + length
    if end > len(data):
        _malformed(code)
    return data[offset:end]


def _uint(data, offset=0, size=1, *, little=False):
    return int.from_bytes(data[offset:offset + size], "little" if little else "big")


def _sint(data, offset, size):
    return int.from_bytes(data[offset:offset + size], "big", signed=True)


def _mac(node_path, address, data):
    return field(node_path, address, data.hex(":"), description="802.11 MAC address.")


def _parse_mac(data, tree):
    control = _uint(_slice(data, 0, 2, "truncated_mac"), size=2, little=True)
    version, frame_type, subtype = control & 3, (control >> 2) & 3, (control >> 4) & 15
    flags = (
        "toDS", "fromDS", "moreFragments", "retry", "powerManagement", "moreData",
        "protectedFrame", "order",
    )
    control_values = {
        "protocolVersion": version, "type": frame_type, "subtype": subtype,
        **{name: (control >> index) & 1 for index, name in enumerate(flags, 8)},
    }
    fields = [group("mac", "frameControl", [
        field("mac.frameControl", name, value) for name, value in control_values.items()
    ], value=control)]
    tree.append(group("", "mac", fields, label="IEEE 802.11 MAC"))
    if len(data) < 10:
        _malformed("truncated_mac")
    if version != 0:
        _unsupported("unsupported_mac_version")
    if frame_type != 2 or subtype & 4:
        _unsupported("unsupported_mac_frame_type")
    header = _slice(data, 0, 24, "truncated_mac")
    sequence = _uint(header, 22, 2, little=True)
    fields.extend([
        field("mac", "durationID", _uint(header, 2, 2, little=True)),
        _mac("mac", "address1", header[4:10]),
        _mac("mac", "address2", header[10:16]),
        _mac("mac", "address3", header[16:22]),
        field("mac", "fragmentNumber", sequence & 15),
        field("mac", "sequenceNumber", sequence >> 4),
    ])
    offset = 24
    four_address = bool(control_values["toDS"] and control_values["fromDS"])
    if four_address:
        fields.append(_mac("mac", "address4", _slice(data, offset, 6, "truncated_mac")))
        offset += 6
    if subtype & 8:
        qos = _uint(_slice(data, offset, 2, "truncated_qos"), size=2, little=True)
        fields.append(field("mac", "qosControl", qos))
        offset += 2
        if control_values["order"]:
            htc = _slice(data, offset, 4, "truncated_ht_control")
            fields.append(field("mac", "htControl", _uint(htc, size=4, little=True)))
            offset += 4
        if qos & 0x80:
            _unsupported("unsupported_amsdu")
        if four_address and qos & 0x100:
            _unsupported("unsupported_mesh_control")
    if control_values["protectedFrame"]:
        _unsupported("protected_mac_payload")
    if control_values["moreFragments"] or sequence & 15:
        _unsupported("fragmented_mac_payload")
    llc = _slice(data, offset, 8, "truncated_llc")
    protocol = _uint(llc, 6, 2)
    tree.append(group("", "llc", [
        field("llc", "dsap", llc[0]), field("llc", "ssap", llc[1]),
        field("llc", "control", llc[2]), field("llc", "oui", llc[3:6].hex()),
        field("llc", "protocolID", protocol),
    ], label="LLC/SNAP"))
    if llc[:6] != b"\xaa\xaa\x03\x00\x00\x00" or protocol != 0x8947:
        _unsupported("unsupported_llc_protocol")
    return offset + 8


def _set_frame_extent(data, end, result):
    """Keep the protocol-defined frame separate from bytes in the capture trailer."""
    trailer = data[end:]
    if len(trailer) == 4 and crc32(data[:end]) == int.from_bytes(trailer, "little"):
        result["tree"].append(field(
            "", "fcs", trailer.hex(), "Present in the MQTT bytes and omitted from PCAP",
            description="IEEE 802.11 frame check sequence.",
        ))
    elif len(trailer) in _CAPTURE_TRAILER_LENGTHS:
        # Observed in V2X2MAP MQTT captures. The extra bytes have no identified source.
        result.update(state="partial", error="unrecognized_capture_trailer")
        result["tree"].append(field(
            "", "captureTrailer", trailer.hex(), "Unidentified bytes omitted from PCAP",
            description="Bytes after the protocol-defined frame. The original MQTT payload retains them.",
        ))
    elif trailer:
        _malformed("unexpected_frame_trailer")
    result.update(link_type=_LINK_IEEE80211, frame_offset=0, frame_length=end)


@lru_cache(maxsize=1)
def _schemas():
    from pycrate_asn1dir import ITS_CAM_2, ITS_DENM_3, ITS_IEEE1609_2, ITS_IS

    return {
        "CAM": ITS_CAM_2.CAM_PDU_Descriptions.CAM,
        "DENM": ITS_DENM_3.DENM_PDU_Descriptions.DENM,
        "MAPEM": ITS_IS.MAPEM_PDU_Descriptions.MAPEM,
        "SPATEM": ITS_IS.SPATEM_PDU_Descriptions.SPATEM,
        "IVIM": ITS_IS.IVIM_PDU_Descriptions.IVIM,
        "SREM": ITS_IS.SREM_PDU_Descriptions.SREM,
        "SSEM": ITS_IS.SSEM_PDU_Descriptions.SSEM,
        "security": ITS_IEEE1609_2.Ieee1609Dot2.Ieee1609Dot2Data,
    }


def _read_asn(kind, data, encoding, include_tree):
    from pycrate_asn1rt.err import ASN1Err, ASN1NotSuppErr
    from pycrate_core.charpy import Charpy, CharpyErr

    with _ASN_LOCK:
        schema = _schemas()[kind]
        buffer = Charpy(data)
        try:
            if encoding == "oer":
                schema.from_oer(buffer)
            else:
                # The structured variant validates alignment padding bits.
                schema.from_uper_ws(buffer)
        except ASN1NotSuppErr:
            _partial(f"unsupported_{kind.lower()}_{encoding}")
        except (ASN1Err, CharpyErr, AssertionError, IndexError, KeyError, ValueError,
                OverflowError, TypeError, RecursionError):
            _malformed(f"invalid_{kind.lower()}_{encoding}")
        value = deepcopy(schema.get_val())
        remaining = buffer.len_bit()
        if remaining % 8 or encoding == "uper" and remaining:
            _malformed(f"unexpected_{kind.lower()}_trailer")
        if include_tree:
            node, unknown = project(schema, value, "", "security" if encoding == "oer" else "facilities")
        else:
            node, unknown = None, has_unknown(schema, value)
        return value, len(data) - remaining // 8, node, unknown


def _parse_security(data, start, result, include_tree):
    # IEEE 1609.2 declares the envelope version in its first octet.
    version = _slice(data, start, 1, "truncated_security_envelope")[0]
    if version != 3:
        result["security"] = "unsupported"
        _unsupported("unsupported_security_version")
    envelope, consumed, node, unknown = _read_asn("security", data[start:], "oer", include_tree)
    if node is not None:
        node["interpretation"] = "IEEE 1609.2 security envelope"
        result["tree"].append(node)
    _set_frame_extent(data, start + consumed, result)
    choice, content = envelope["content"]
    if choice == "unsecuredData":
        result["security"] = "unsigned"
        return content, unknown
    if choice != "signedData":
        result["security"] = "unsupported"
        if choice == "encryptedData":
            _partial("encrypted_content")
        _unsupported("unsupported_security_content")
    result["security"] = "signed_unverified"
    embedded = content["tbsData"]["payload"].get("data")
    if embedded is None:
        _partial("signed_payload_unavailable")
    if embedded.get("protocolVersion") != 3:
        _partial("unsupported_embedded_security_version")
    choice, plaintext = embedded["content"]
    if choice != "unsecuredData":
        _partial("encrypted_content" if choice == "encryptedData" else "unsupported_nested_security")
    return plaintext, unknown


def _source_vector(path, name, data, long=True):
    vector = f"{path}.{name}"
    address, timestamp = data[:8], _uint(data, 8, 4)
    latitude, longitude = _sint(data, 12, 4), _sint(data, 16, 4)
    address_flags = _uint(address, size=2)
    fields = [
        group(vector, "GN_ADDR", [
            field(f"{vector}.GN_ADDR", "M", address_flags >> 15,
                  description="Whether the address was configured manually."),
            field(f"{vector}.GN_ADDR", "ST", (address_flags >> 10) & 31,
                  description="ITS station type reported by the network layer."),
            field(f"{vector}.GN_ADDR", "reserved", address_flags & 1023),
            _mac(f"{vector}.GN_ADDR", "MID", address[2:]),
        ], value=address.hex(), description="GeoNetworking address."),
        field(vector, "TST", timestamp, unit="ms", description="GeoNetworking position timestamp, modulo 2³²."),
        field(vector, "latitude", latitude, str(latitude / 10_000_000), "°"),
        field(vector, "longitude", longitude, str(longitude / 10_000_000), "°"),
    ]
    if long:
        speed = _uint(data, 20, 2)
        encoded_speed = speed & 0x7fff
        signed_speed = (encoded_speed ^ 0x4000) - 0x4000
        fields.extend([
            field(vector, "PAI", speed >> 15, description="Position accuracy indicator."),
            field(vector, "speed", signed_speed, str(signed_speed / 100), "m/s"),
            field(vector, "heading", _uint(data, 22, 2), str(_uint(data, 22, 2) / 10), "°"),
        ])
    return group(path, name, fields)


def _extended_fields(header_type, subtype, data):
    path = "geonetworking.extended"
    fields = []
    offset = 0
    if header_type != 1 and (header_type, subtype) != (5, 0):
        fields.extend([field(path, "SN", _uint(data, size=2)), field(path, "reserved", _uint(data, 2, 2))])
        offset = 4
    fields.append(_source_vector(path, "sourcePositionVector", data[offset:offset + 24]))
    tail = data[offset + 24:]
    if header_type == 2 or (header_type, subtype) == (6, 1):
        fields.append(_source_vector(path, "destinationPositionVector", tail, long=False))
    elif header_type in (3, 4):
        latitude, longitude = _sint(tail, 0, 4), _sint(tail, 4, 4)
        fields.extend([
            field(path, "geoAreaPositionLatitude", latitude, str(latitude / 10_000_000), "°"),
            field(path, "geoAreaPositionLongitude", longitude, str(longitude / 10_000_000), "°"),
            field(path, "distanceA", _uint(tail, 8, 2), unit="m"),
            field(path, "distanceB", _uint(tail, 10, 2), unit="m"),
            field(path, "angle", _uint(tail, 12, 2), unit="°"),
            field(path, "reservedTail", _uint(tail, 14, 2)),
        ])
    elif (header_type, subtype) == (5, 0):
        fields.append(field(path, "mediaDependentData", _uint(tail, size=4)))
    elif (header_type, subtype) == (6, 0):
        fields.append(field(path, "requestGNAddress", tail.hex()))
    return fields


def _parse_network(data, offset, result, include_tree):
    basic = _slice(data, offset, 4, "truncated_basic_header")
    version, next_header = basic[0] >> 4, basic[0] & 15
    lifetime = basic[2]
    multiplier = (0.05, 1, 10, 100)[lifetime & 3]
    fields = [group("geonetworking", "basic", [
        field("geonetworking.basic", "version", version),
        field("geonetworking.basic", "nextHeader", next_header, {1: "Common header", 2: "Secured packet"}.get(next_header)),
        field("geonetworking.basic", "reserved", basic[1]),
        field("geonetworking.basic", "lifetime", lifetime, f"{(lifetime >> 2) * multiplier:g}", "s"),
        field("geonetworking.basic", "remainingHopLimit", basic[3]),
    ])]
    result["tree"].append(group("", "geonetworking", fields, label="GeoNetworking"))
    if version != 1:
        _unsupported("unsupported_geonetworking_version")
    unknown_security = False
    if next_header == 2:
        common, unknown_security = _parse_security(data, offset + 4, result, include_tree)
    elif next_header == 1:
        result["security"] = "unsigned"
        common = data[offset + 4:]
    else:
        _unsupported("unsupported_geonetworking_next_header")

    header = _slice(common, 0, 8, "truncated_common_header")
    transport, header_type, subtype = header[0] >> 4, header[1] >> 4, header[1] & 15
    payload_length = _uint(header, 4, 2)
    extension = _GN_EXTENSIONS.get((header_type, subtype))
    path = "geonetworking.common"
    fields.append(group("geonetworking", "common", [
        field(path, "nextHeader", transport, {0: "Any", 1: "BTP-A", 2: "BTP-B", 3: "IPv6"}.get(transport)),
        field(path, "reservedNextHeader", header[0] & 15),
        field(path, "headerType", header_type),
        field(path, "headerSubtype", subtype, extension[0] if extension else None),
        field(path, "trafficClass", header[2]), field(path, "flags", header[3]),
        field(path, "payloadLength", payload_length, unit="octets"),
        field(path, "maxHopLimit", header[6]), field(path, "reserved", header[7]),
    ]))
    if extension is None:
        _unsupported("unsupported_geonetworking_extension")
    extended = _slice(common, 8, extension[1], "truncated_extended_header")
    fields.append(group("geonetworking", "extended", _extended_fields(header_type, subtype, extended),
                        label=extension[0]))
    transport_start = 8 + extension[1]
    payload = _slice(common, transport_start, payload_length, "truncated_geonetworking_payload")
    if next_header == 1:
        _set_frame_extent(data, offset + 4 + transport_start + payload_length, result)
    elif len(common) != transport_start + payload_length:
        _malformed("unexpected_embedded_trailer")
    # A GeoNetworking beacon terminates at the extended header (ETSI EN 302 636-4-1, Table 20).
    if (header_type, subtype, transport, payload_length) == (1, 0, 0, 0):
        result["message_type"] = "BEACON"
        return None, b"", unknown_security
    if transport not in (1, 2):
        _unsupported("unsupported_transport")
    btp = _slice(payload, 0, 4, "truncated_btp")
    port = _uint(btp, size=2)
    result["tree"].append(group("", "btp", [
        field("btp", "destinationPort", port, _SERVICES.get(port, (None, None))[1]),
        field("btp", "sourcePort" if transport == 1 else "destinationPortInfo", _uint(btp, 2, 2)),
    ], label="BTP-A" if transport == 1 else "BTP-B"))
    return port, payload[4:], unknown_security


def _position(container, latitude_key, longitude_key, role, **identifiers):
    lat, lon = container.get(latitude_key), container.get(longitude_key)
    if (type(lat) is not int or type(lon) is not int
            or not -900_000_000 <= lat <= 900_000_000
            or not -1_800_000_000 <= lon <= 1_800_000_000):
        return None
    return {"role": role, "latitude": lat / 10_000_000, "longitude": lon / 10_000_000, **identifiers}


def _intersection(container, kind="intersection", **fields):
    key = container.get("id", {})
    return {"kind": kind, "region": key.get("region"), "intersection_id": key.get("id"), **fields}


def _extract_metadata(kind, decoded, result, include_tree):
    locations = result["locations"]
    references = result["references"]
    position = None
    if kind == "CAM":
        parameters = decoded["cam"]["camParameters"]
        basic = parameters["basicContainer"]
        result["station_type"] = basic["stationType"]
        position = _position(basic["referencePosition"], "latitude", "longitude", "station")
        choice, high_frequency = parameters["highFrequencyContainer"]
        if choice == "basicVehicleContainerHighFrequency":
            heading = high_frequency["heading"]["headingValue"]
            if 0 <= heading < 3600:
                references.append({"kind": "cam_heading", "degrees": heading / 10})
            references.append({
                "kind": "cam_motion", "speed_cms": high_frequency["speed"]["speedValue"],
                "drive_direction": high_frequency["driveDirection"],
            })
    elif kind == "DENM":
        management = decoded["denm"]["management"]
        result["station_type"] = management["stationType"]
        position = _position(management["eventPosition"], "latitude", "longitude", "event")
        action = management["actionID"]
        cause = decoded["denm"].get("situation", {}).get("eventType", {})
        references.append({
            "kind": "denm_action", "originating_station_id": action["originatingStationID"],
            "sequence_number": action["sequenceNumber"], "detection_time": management["detectionTime"],
            "reference_time": management["referenceTime"], "validity_duration": management.get("validityDuration", 600),
            "termination": management.get("termination"), "cause_code": cause.get("causeCode"),
            "subcause_code": cause.get("subCauseCode"),
        })
    elif kind == "IVIM":
        reference, points, detail = project_ivim(decoded["ivi"], full=include_tree, position=_position)
        references.append(reference)
        locations.extend(points)
        if detail is not None:
            result["ivim_detail"] = detail
    elif kind == "MAPEM":
        layouts = []
        for reference, layout in mapem_intersections(decoded["map"], full=include_tree):
            references.append(reference)
            geometry = decoded["map"]["intersections"][reference["index"]]
            identifiers = {key: reference[key] for key in ("region", "intersection_id", "revision", "index")}
            location = _position(geometry["refPoint"], "lat", "long", "intersection", **identifiers)
            if location is not None:
                locations.append(location)
            if layout is not None:
                layouts.append(layout)
        if layouts:
            result["intersection_layouts"] = layouts
    elif kind == "SPATEM":
        intersections = decoded["spat"]["intersections"]
        identities = Counter((item["id"].get("region"), item["id"]["id"]) for item in intersections)
        for index, intersection in enumerate(intersections):
            identity = intersection["id"].get("region"), intersection["id"]["id"]
            states, clock, details = project_spatem(intersection, full=include_tree, ambiguous=identities[identity] > 1)
            references.append(_intersection(intersection, revision=intersection["revision"],
                                            signal_groups=[state["group"] for state in states],
                                            signal_states=states, signal_clock=clock))
            if include_tree:
                result.setdefault("signal_details", {})[str(index)] = details
    elif kind == "SREM":
        message = decoded["srm"]
        vector = message["requestor"].get("position", {})
        position = _position(vector.get("position", {}), "lat", "long", "station")
        for package in message.get("requests", []):
            request = package["request"]
            references.append(_intersection(request, "signal_request", request_id=request["requestID"]))
    elif kind == "SSEM":
        for status in decoded["ssm"]["status"]:
            references.append(_intersection(status))
            for package in status["sigStatus"]:
                if "requester" in package:
                    references.append(_intersection(status, "signal_request", request_id=package["requester"]["request"]))
    if position is not None:
        locations.append(position)


def _parse_facilities(port, data, result, include_tree):
    service = _SERVICES.get(port)
    if service is None:
        _unsupported("unsupported_btp_port")
    header = _slice(data, 0, 6, "truncated_its_pdu_header")
    protocol_version, message_id, station_id = header[0], header[1], _uint(header, 2, 4)
    result.update(protocol_version=protocol_version, message_id=message_id, station_id=station_id,
                  message_type=_MESSAGE_NAMES.get(message_id))
    # These three constrained aligned fields precede the variable facilities body.
    header_node = group("facilities", "header", [
        field("facilities.header", "protocolVersion", protocol_version),
        field("facilities.header", "messageID", message_id, result["message_type"]),
        field("facilities.header", "stationID", station_id),
    ])
    result["tree"].append(group("", "facilities", [header_node], label="ITS facilities"))
    expected_id, kind = service
    if message_id != expected_id:
        _partial("btp_message_id_mismatch")
    if protocol_version != 2:
        _partial("unsupported_facilities_version")
    decoded, _, node, unknown = _read_asn(kind, data, "uper", include_tree)
    if node is not None:
        node["interpretation"] = kind
        result["tree"][-1] = node
    _extract_metadata(kind, decoded, result, include_tree)
    return unknown


def decode(payload: bytes, *, include_tree: bool = True) -> dict:
    """Dissect an untouched MQTT record. Unsupported data remains searchable."""
    result = {
        "state": "complete",
        "error": None,
        "version": DECODER_VERSION,
        "message_type": None,
        "message_id": None,
        "protocol_version": None,
        "station_id": None,
        "station_type": None,
        "security": "indeterminate",
        "summary": "",
        "link_type": None,
        "frame_offset": None,
        "frame_length": None,
        "tree": [],
        "locations": [],
        "references": [],
    }
    try:
        if len(payload) > _MAX_FRAME_BYTES:
            _unsupported("frame_exceeds_decoder_limit")
        offset = _parse_mac(payload, result["tree"])
        port, facilities, unknown_security = _parse_network(payload, offset, result, include_tree)
        unknown_facilities = port is not None and _parse_facilities(port, facilities, result, include_tree)
        if unknown_security or unknown_facilities:
            _partial("unknown_asn1_extensions")
    except _FrameStop as stop:
        result.update(state=stop.state, error=stop.code)
    kind = "GeoNetworking beacon" if result["message_type"] == "BEACON" else result["message_type"]
    station = result["station_id"]
    summary = f"{kind} from station {station}" if kind and station is not None else kind
    if not summary:
        summary = "ITS-G5 frame" if result["state"] == "complete" else result["state"].capitalize() + " frame"
    if result["error"]:
        summary += f" · {result['error'].replace('_', ' ')}"
    result["summary"] = summary
    if not include_tree:
        result["tree"] = []
    return result
