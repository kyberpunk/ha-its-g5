"""Project schema values without dropping fields that lack teaching annotations."""
from __future__ import annotations

# Annotations for the ASN.1 revisions shipped in pycrate 0.8.1. Named values,
# choices and extension indices also come from the corresponding schema.
ANNOTATION_VERSION = 1
_TYPE_DESCRIPTIONS = {
    "StationID": "Identifier reported by the ITS station. It can change over time.",
    "StationType": "Reported category of the ITS station.",
    "GenerationDeltaTime": "Message generation time in milliseconds modulo 65,536 on the ITS clock.",
    "ReferencePosition": "Reported WGS 84 reference position and its uncertainty.",
    "ReferencePositionWithConfidence": "Reported WGS 84 reference position and its uncertainty.",
    "PosConfidenceEllipse": "Shape and orientation of the horizontal position uncertainty ellipse.",
    "Latitude": "WGS 84 latitude north of the equator.",
    "Longitude": "WGS 84 longitude east of the prime meridian.",
    "HeadingValue": "Direction of travel clockwise from geographic north.",
    "HeadingConfidence": "Accuracy bound associated with the reported heading.",
    "SpeedValue": "Horizontal speed reported by the ITS station.",
    "SpeedConfidence": "Accuracy category or bound for the reported speed.",
    "VehicleLengthValue": "Reported physical vehicle length.",
    "VehicleWidth": "Reported physical vehicle width.",
    "LongitudinalAccelerationValue": "Acceleration along the vehicle’s direction of travel.",
    "AltitudeValue": "Height above the WGS 84 ellipsoid.",
    "SemiAxisLength": "Length of a horizontal confidence ellipse semi-axis.",
    "YawRateValue": "Rate of change of the vehicle’s orientation around its vertical axis.",
    "TimestampIts": "Elapsed time since the ITS epoch at the start of 2004.",
    "ValidityDuration": "Period for which the reported event is valid after its detection time.",
    "TransmissionInterval": "Time interval between transmissions of the event notification.",
    "ActionID": "Event notification identifier formed from the originator and its sequence number.",
    "SequenceNumber": "Sequence number assigned by the originating station.",
    "CauseCodeType": "Classification of the reported event.",
    "SubCauseCodeType": "Detail category whose meaning depends on the event cause code.",
    "Termination": "Whether the originator cancels the event or another station negates it.",
    "IntersectionReferenceID": "Intersection identifier with an optional road regulator region.",
    "RoadRegulatorID": "Road regulator region that scopes the intersection identifier.",
    "IntersectionID": "Identifier of the intersection within its applicable region.",
    "IntersectionGeometry": "Reference point, lanes and topology of the intersection.",
    "Position3D": "WGS 84 position with optional elevation.",
    "Elevation": "Height above the reference ellipsoid.",
    "GenericLane": "One lane and its attributes, geometry and connections.",
    "LaneID": "Identifier of a lane within its intersection.",
    "LaneAttributes": "Direction, shared usage and type of the lane.",
    "LaneDirection": "Named flags describing which direction the lane serves.",
    "NodeOffsetPointXY": "Offset or geographic coordinates for a lane geometry point.",
    "ConnectingLane": "Lane reached by this connection and its maneuver information.",
    "Connection": "Connection from the current lane to another lane.",
    "SignalGroupID": "Identifier shared by movements controlled by the same signal group.",
    "IntersectionState": "Current traffic signal states reported for one intersection.",
    "MovementEvent": "Signal phase and optional timing for one event in a movement state.",
    "MovementPhaseState": "Present or predicted signal indication for the movement.",
    "TimeChangeDetails": "Timing bounds and timing confidence for the signal state change.",
    "TimeMark": "Tenths of a second within the applicable UTC hour, with special values.",
    "TimeIntervalConfidence": "Encoded confidence category for the likely transition time.",
    "RequestID": "Identifier used to match a signal status response to a request.",
    "SignalRequest": "Request for signal priority at an intersection and its lane associations.",
    "PriorityRequestType": "Whether this is a new priority request, an update, or a cancellation.",
    "RequestorDescription": "Identifier and attributes of the party requesting priority.",
    "RequestorPositionVector": "Reported position and optional movement of the requestor.",
    "IntersectionAccessPoint": "Lane, approach or connection identifying an intersection access point.",
    "SignalRequesterInfo": "References to the requesting party and request identifier.",
    "PrioritizationResponseStatus": "Response state reported by the traffic signal controller.",
    "DSecond": "Millisecond within the indicated minute, with special values.",
    "MinuteOfTheYear": "Minute counted from the start of the indicated year.",
    "SignerIdentifier": "Certificate digest, certificate list or self identifier carried by this envelope.",
    "Signature": "Signature bytes carried by the envelope. Their validity is unverified.",
    "Psid": "Service identifier carried by the security envelope.",
    "Time64": "Microseconds from the start of 2004 on the IEEE 1609.2 time scale.",
    "Velocity": "Reported speed of an object or recommended speed of travel.",
    "IviStatus": "Whether the provider reports new information, an update, a cancellation or a negation.",
    "LanePosition": "Position counted from the innermost driving lane, with special values for shoulders and off-road positions.",
    "ZoneId": "Identifier of a zone defined by the sender.",
    "VcCode": "Vienna Convention sign class, number and option, with optional value and unit.",
}
_FIELD_DESCRIPTIONS = {
    "protocolVersion": "Protocol version carried in this header or envelope.",
    "messageID": "Identifier used to select the ITS facilities message type.",
    "stationID": _TYPE_DESCRIPTIONS["StationID"],
    "msgIssueRevision": "Message issue revision carried by the map data.",
    "eventPosition": "Reported location of the event, independent of receiver location.",
    "detectionTime": "Time the source reports detecting the event, on the ITS time scale.",
    "referenceTime": "Time assigned to this notification update, on the ITS time scale.",
    "subCauseCode": _TYPE_DESCRIPTIONS["SubCauseCodeType"],
    "laneSet": "All lanes in this geometry.",
    "signalGroup": _TYPE_DESCRIPTIONS["SignalGroupID"],
    "state-time-speed": "Signal phases and their timing and speed information for this movement.",
    "inBoundLane": "Lane or approach by which the requesting vehicle will enter.",
    "outBoundLane": "Lane or approach by which the requesting vehicle will leave.",
    "inboundOn": "Inbound lane or approach associated with the reported status.",
    "outboundOn": "Outbound lane or approach associated with the reported status.",
    "serviceProviderId": "Country code and identifier of the originating IVI provider.",
    "iviIdentificationNumber": "Identifier of this information within the originating provider.",
    "validFrom": "Beginning of the validity period reported by the provider, on the ITS time scale.",
    "validTo": "End of the validity period reported by the provider, on the ITS time scale.",
    "applicableLanes": "Lane positions reported for this part of the message.",
    "textContent": "Original text transmitted by the sender.",
}
# Decimal places match the physical step where it is a power of ten.
_SCALES = {
    "Latitude": (10_000_000, "°"), "Longitude": (10_000_000, "°"),
    "HeadingValue": (10, "°"), "HeadingConfidence": (10, "°"),
    "SpeedValue": (100, "m/s"), "SpeedConfidence": (100, "m/s"),
    "AltitudeValue": (100, "m"), "SemiAxisLength": (100, "m"),
    "VehicleLengthValue": (10, "m"), "VehicleWidth": (10, "m"),
    "LongitudinalAccelerationValue": (10, "m/s²"),
    "LateralAccelerationValue": (10, "m/s²"), "VerticalAccelerationValue": (10, "m/s²"),
    "YawRateValue": (100, "°/s"), "CurvatureValue": (10_000, "m⁻¹"),
    "ValidityDuration": (1, "s"), "TransmissionInterval": (1, "ms"),
    "GenerationDeltaTime": (1, "ms"), "TimestampIts": (1, "ms"),
    "TimeMark": (10, "s"), "DSecond": (1, "ms"), "MinuteOfTheYear": (1, "min"),
    "Time64": (1, "µs"),
    "Velocity": (50, "m/s"), "Elevation": (10, "m"),
    "Angle": (80, "°"), "Heading": (80, "°"),
}


def _path(parent, name):
    return f"{parent}.{name}" if parent else name


def field(parent, name, value=None, interpretation=None, unit=None, description=None):
    """Make one field with its stable path, original name and interpretation."""
    return {
        "path": _path(parent, name), "name": name, "value": value,
        "interpretation": interpretation, "unit": unit,
        "description": description or _FIELD_DESCRIPTIONS.get(name, "No explanatory annotation yet."),
    }


def group(parent, name, children, *, value=None, label=None, description=None):
    return {**field(parent, name, value, label, description=description), "children": children}


def _type_name(schema):
    ref = getattr(schema, "_typeref", None)
    called = getattr(ref, "called", None)
    return called[-1] if isinstance(called, tuple) and called else getattr(schema, "_name", None)


def _description(name, type_name):
    return _FIELD_DESCRIPTIONS.get(name) or _TYPE_DESCRIPTIONS.get(type_name)


def _integer_value(schema, type_name, value):
    names = getattr(schema, "_cont", None)
    if names is not None:
        for name, named_value in names.items():
            if value == named_value and name in ("unavailable", "outOfRange"):
                return ("Unavailable" if name == "unavailable" else "Out of range"), None
    if type_name == "TimeMark" and value >= 36000:
        return ("More than 3600 seconds" if value == 36000 else "Unavailable"), None
    if type_name == "DSecond" and value >= 60000:
        if value == 65535:
            return "Unavailable", None
        if value >= 61000:
            return "Reserved", None
    if type_name == "MinuteOfTheYear" and value == 527040:
        return "Unavailable", None
    if type_name == "HeadingValue" and value == 3600:
        return "Reserved", None
    if (type_name, value) in {("Velocity", 8191), ("Elevation", -4096), ("Heading", 28800), ("Angle", 28800)}:
        return "Unavailable", None
    if ((type_name == "Latitude" and value > 900_000_000)
            or (type_name == "Longitude" and value > 1_800_000_000)):
        return "Unavailable", None
    if type_name in {"Offset-B10", "Offset-B11", "Offset-B12", "Offset-B13", "Offset-B14", "Offset-B16"}:
        return f"{value / 100:g}", "m"
    if type_name in _SCALES:
        divisor, unit = _SCALES[type_name]
        if divisor == 1:
            return str(value), unit
        return f"{value / divisor:.7f}".rstrip("0").rstrip("."), unit
    if names is not None:
        for name, named_value in names.items():
            if named_value == value:
                return name, None
    if abs(value) >= 1 << 53:
        return str(value), None
    return None, None


def _unknown(value, parent, name):
    if isinstance(value, bytes):
        value = value.hex()
    elif isinstance(value, tuple):
        value = list(value)
    if isinstance(value, dict):
        children = [_unknown(child, _path(parent, name), key) for key, child in value.items()]
        return group(parent, name, children, description="Decoded without a recognized ASN.1 field schema.")
    if isinstance(value, list):
        children = [_unknown(child, _path(parent, name), str(index)) for index, child in enumerate(value)]
        return group(parent, name, children, description="Decoded without a recognized ASN.1 field schema.")
    return field(parent, name, value, description="Preserved data from an unrecognized ASN.1 field or extension.")


def _member(schema, key):
    members = getattr(schema, "_cont", None)
    return members[key] if members is not None and key in members else None


def _open_member(schema, reference):
    from pycrate_asn1rt.err import ASN1Err

    if isinstance(reference, str) and reference.startswith("_unk_"):
        return None
    if hasattr(reference, "TYPE"):
        return reference
    try:
        return schema._get_val_obj(reference)
    except ASN1Err:
        return None


def _open_name(reference):
    if isinstance(reference, str):
        return reference
    if isinstance(reference, tuple):
        return ".".join(reference)
    return getattr(reference, "_name", "value")


def has_unknown(schema, value):
    """Detect unknown fields during archive processing without projecting nodes."""
    if schema is None:
        return True
    syntax = schema.TYPE
    if syntax in ("SEQUENCE", "SET"):
        return any(has_unknown(_member(schema, key), child) for key, child in value.items())
    if syntax in ("SEQUENCE OF", "SET OF"):
        return any(has_unknown(schema._cont, child) for child in value)
    if syntax == "CHOICE":
        return has_unknown(_member(schema, value[0]), value[1])
    if syntax == "ENUMERATED":
        return value not in schema._cont
    if syntax in ("OPEN_TYPE", "ANY") and isinstance(value, tuple):
        return has_unknown(_open_member(schema, value[0]), value[1])
    if syntax in ("OBJECT IDENTIFIER", "RELATIVE-OID"):
        return False
    if syntax == "BIT STRING" and isinstance(value, tuple) and isinstance(value[0], int):
        return False
    return isinstance(value, (tuple, list, dict))


def project(schema, value, parent, name):
    """Return a JSON-serializable node and whether it contains unknown data."""
    if schema is None:
        return _unknown(value, parent, name), True
    syntax = schema.TYPE
    type_name = _type_name(schema)
    description = _description(name, type_name)
    path = _path(parent, name)
    if syntax in ("SEQUENCE", "SET"):
        items = [project(_member(schema, key), child, path, key) for key, child in value.items()]
        return group(parent, name, [item for item, _ in items], description=description), any(flag for _, flag in items)
    if syntax in ("SEQUENCE OF", "SET OF"):
        items = [project(schema._cont, child, path, str(index)) for index, child in enumerate(value)]
        return group(parent, name, [item for item, _ in items], description=description), any(flag for _, flag in items)
    if syntax == "CHOICE":
        choice, child = value
        item, unknown = project(_member(schema, choice), child, path, choice)
        return group(parent, name, [item], value=choice, description=description), unknown
    if syntax in ("OPEN_TYPE", "ANY") and isinstance(value, tuple):
        reference, child = value
        child_name = _open_name(reference)
        item, unknown = project(_open_member(schema, reference), child, path, child_name)
        return group(parent, name, [item], value=child_name, description=description), unknown
    if syntax == "ENUMERATED":
        if value in schema._cont:
            return field(parent, name, schema._cont[value], value, description=description), False
        return field(parent, name, value, "Unknown enumeration extension", description=description), True
    if syntax == "BIT STRING" and isinstance(value, tuple) and isinstance(value[0], int):
        bits, length = value
        encoded = {"bits": f"{bits:0{length}b}" if length else "", "bit_length": length}
        names = getattr(schema, "_cont", None)
        labels = [label for label, offset in names.items()
                  if offset < length and bits & 1 << (length - offset - 1)] if names else []
        return field(parent, name, encoded, ", ".join(labels) or None, description=description), False
    if syntax == "INTEGER":
        interpretation, unit = _integer_value(schema, type_name, value)
        return field(parent, name, value, interpretation, unit, description), False
    if syntax in ("OBJECT IDENTIFIER", "RELATIVE-OID"):
        return field(parent, name, list(value), ".".join(map(str, value)), description=description), False
    if isinstance(value, bytes):
        return field(parent, name, value.hex(), "Hexadecimal octets", description=description), False
    if syntax == "NULL":
        return field(parent, name, None, "Present", description=description), False
    if isinstance(value, (tuple, list, dict)):
        # ASN.1 OPEN TYPE values can contain a schema name and paired value.
        node = _unknown(value, parent, name)
        if description:
            node["description"] = description
        return node, True
    return field(parent, name, value, description=description), False
