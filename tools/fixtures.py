"""Synthetic ITS-G5 frames for a disposable MQTT and Home Assistant lab.

No third-party fixture bytes are included. The outer headers, geometry, event,
request and security values are fabricated. The signatures and certificate
are placeholders generated for encoding and must never be treated as valid.
"""
from __future__ import annotations

from struct import pack
from time import time_ns

from pycrate_asn1dir import ITS_CAM_2, ITS_DENM_3, ITS_IEEE1609_2, ITS_IS

MAC_QOS = bytes.fromhex("88000000 ffffffffffff 020000000001 ffffffffffff 0000 0000")
LLC = bytes.fromhex("aaaa030000008947")
INTERSECTION = {"region": 3, "id": 2501}
LATITUDE = 501234567
LONGITUDE = 144567890
STATION = 3_014_000_123


def _position(latitude=LATITUDE, longitude=LONGITUDE):
    return {
        "latitude": latitude, "longitude": longitude,
        "positionConfidenceEllipse": {
            "semiMajorConfidence": 15, "semiMinorConfidence": 13, "semiMajorOrientation": 800,
        },
        "altitude": {"altitudeValue": 23050, "altitudeConfidence": "alt-000-20"},
    }


def _header(message_id, station=STATION):
    return {"protocolVersion": 2, "messageID": message_id, "stationID": station}


def _cam(station=STATION, station_type=6, position=None):
    vehicle = ("basicVehicleContainerHighFrequency", {
        "heading": {"headingValue": 810, "headingConfidence": 10},
        "speed": {"speedValue": 650, "speedConfidence": 3},
        "driveDirection": "forward", "vehicleWidth": 25,
        "vehicleLength": {"vehicleLengthValue": 112, "vehicleLengthConfidenceIndication": "noTrailerPresent"},
        "longitudinalAcceleration": {"longitudinalAccelerationValue": 3, "longitudinalAccelerationConfidence": 5},
        "curvature": {"curvatureValue": 0, "curvatureConfidence": "unavailable"},
        "curvatureCalculationMode": "yawRateUsed",
        "yawRate": {"yawRateValue": 0, "yawRateConfidence": "degSec-000-10"},
    })
    return ITS_CAM_2.CAM_PDU_Descriptions.CAM.to_uper({
        "header": _header(2, station),
        "cam": {
            "generationDeltaTime": 1024,
            "camParameters": {
                "basicContainer": {"stationType": station_type, "referencePosition": position or _position()},
                "highFrequencyContainer": ("rsuContainerHighFrequency", {}) if station_type == 15 else vehicle,
            },
        },
    })


def moving_cams(steps=4, senders=1):
    """Generate interleaved mobile reports with a small eastbound displacement."""
    return [
        frame(2001, _cam(STATION + sender, position=_position(
            latitude=LATITUDE + 5000 * sender, longitude=LONGITUDE + 15 * step,
        )))
        for step in range(steps) for sender in range(senders)
    ]


def _denm(detection=700000000000, reference=700000004000, position=None, *, termination=None, duration=120, cause=3):
    management = {
        "actionID": {"originatingStationID": STATION + 1, "sequenceNumber": 77},
        "detectionTime": detection, "referenceTime": reference,
        "eventPosition": position or _position(), "stationType": 15,
    }
    if duration is not None:
        management["validityDuration"] = duration
    if termination is not None:
        management["termination"] = termination
    return ITS_DENM_3.DENM_PDU_Descriptions.DENM.to_uper({
        "header": _header(1, STATION + 1),
        "denm": {
            "management": management,
            "situation": {"informationQuality": 4, "eventType": {"causeCode": cause, "subCauseCode": 1}},
        },
    })


def _lane(number, inbound, north):
    lane = {
        "laneID": number,
        "laneAttributes": {"directionalUse": (2 if inbound else 1, 2), "sharedWith": (0, 10),
                           "laneType": ("vehicle", (0, 8))},
        "nodeList": ("nodes", [
            {"delta": ("node-XY1", {"x": 70, "y": north})},
            {"delta": ("node-XY1", {"x": -15, "y": north})},
        ]),
    }
    if inbound:
        lane["connectsTo"] = [{"connectingLane": {"lane": 2}, "signalGroup": 1}]
    return lane


def _mapem(multiple=False, *, revision=4, group=1):
    intersections = [{
        "name": "Synthetic Junction", "id": INTERSECTION, "revision": revision,
        "refPoint": {"lat": LATITUDE, "long": LONGITUDE},
        "laneSet": [_lane(1, True, 400), _lane(2, False, -400)],
    }]
    intersections[0]["laneSet"][0]["connectsTo"][0]["signalGroup"] = group
    if multiple:
        intersections.append({
            "name": "Synthetic Junction East", "id": {**INTERSECTION, "id": 2502}, "revision": 4,
            "refPoint": {"lat": LATITUDE + 44_000, "long": LONGITUDE + 112_000},
            "laneSet": [_lane(1, True, 400), _lane(2, False, -400)],
        })
    return ITS_IS.MAPEM_PDU_Descriptions.MAPEM.to_uper({
        "header": _header(5, 12310),
        "map": {
            "msgIssueRevision": 4,
            "intersections": intersections,
        },
    })


def _spatem(*, revision=4, group=1, phase="protected-Movement-Allowed", station=12310):
    return ITS_IS.SPATEM_PDU_Descriptions.SPATEM.to_uper({
        "header": _header(4, station),
        "spat": {"intersections": [{
            "id": INTERSECTION, "revision": revision, "status": (0, 16),
            "states": [{"signalGroup": group, "state-time-speed": [{
                "eventState": phase,
                "timing": {"startTime": 100, "minEndTime": 200, "maxEndTime": 250,
                           "likelyTime": 225, "confidence": 5},
            }]}],
        }]},
    })


def timed_spatem(*, millisecond=10_000, with_timing=True, group_count=1):
    """Encode the recorded-prediction vector and same-phase revisions."""
    events = [{"eventState": "protected-Movement-Allowed"}, {"eventState": "protected-clearance"}]
    if with_timing:
        events[0]["timing"] = {"minEndTime": 31990, "likelyTime": 32020, "maxEndTime": 32050, "confidence": 5}
        events[1]["timing"] = {"minEndTime": 32050, "maxEndTime": 32100}
    return ITS_IS.SPATEM_PDU_Descriptions.SPATEM.to_uper({
        "header": _header(4, 12310),
        "spat": {"intersections": [{
            "id": INTERSECTION, "revision": 4, "status": (0, 16), "moy": 2153, "timeStamp": millisecond,
            "states": [{"signalGroup": group, "state-time-speed": events} for group in range(1, group_count + 1)],
        }]},
    })


def replay_frames():
    """Deterministic MAPEM revision and SPATEM phase sequence, separate from default counts."""
    return [
        frame(2003, _mapem(multiple=True)),
        frame(2004, _spatem(phase="stop-And-Remain")),
        frame(2004, _spatem()),
        frame(2003, _mapem(revision=5, group=2)),
        frame(2004, _spatem(revision=5, group=2, phase="permissive-Movement-Allowed")),
    ]


def ivim_value(*, status=0, timestamp=None, provider=15, identification=42, station=STATION):
    """Build a synthetic C14 report or a positionless management-only termination."""
    mandatory = {
        "serviceProviderId": {"countryCode": (123, 10), "providerIdentifier": provider},
        "iviIdentificationNumber": identification, "iviStatus": status,
    }
    if timestamp is not None:
        mandatory["timeStamp"] = timestamp
    ivi = {"mandatory": mandatory}
    if status not in (2, 3):
        ivi["optional"] = [
            ("glc", {"referencePosition": _position(), "parts": [{"zoneId": 1}]}),
            ("giv", [{
                "iviType": 1, "applicableLanes": [2], "relevanceZoneIds": [1],
                "roadSignCodes": [{"code": ("viennaConvention", {
                    "roadSignClass": 2, "roadSignCode": 14, "vcOption": 0, "unit": 0, "value": 80,
                })}],
                "extraText": [{"language": (0, 10), "textContent": "Práce na silnici"}],
            }]),
        ]
    return {"header": _header(6, station), "ivi": ivi}


def ivim_frame(value=None, **options):
    """Encode an IVIM fixture independently of the ordered smoke fixtures."""
    facilities = ITS_IS.IVIM_PDU_Descriptions.IVIM.to_uper(ivim_value(**options) if value is None else value)
    return frame(2006, facilities)


def _srem():
    return ITS_IS.SREM_PDU_Descriptions.SREM.to_uper({
        "header": _header(9),
        "srm": {
            "second": 2250, "sequenceNumber": 1,
            "requests": [{"request": {
                "id": INTERSECTION, "requestID": 7, "requestType": "priorityRequest",
                "inBoundLane": ("lane", 1), "outBoundLane": ("lane", 2),
            }, "second": 20000, "duration": 5000}],
            "requestor": {
                "id": ("stationID", STATION), "type": {"role": "publicTransport"},
                "position": {"position": {"lat": LATITUDE - 1500, "long": LONGITUDE}},
            },
        },
    })


def _ssem():
    return ITS_IS.SSEM_PDU_Descriptions.SSEM.to_uper({
        "header": _header(10, 12310),
        "ssm": {"second": 2400, "status": [{
            "sequenceNumber": 1, "id": INTERSECTION,
            "sigStatus": [{
                "requester": {"id": ("stationID", STATION), "request": 7, "sequenceNumber": 1},
                "inboundOn": ("lane", 1), "outboundOn": ("lane", 2), "status": "granted",
            }],
        }]},
    })


def common_payload(port, facilities):
    """Construct an unfragmented single-hop GeoNetworking payload with BTP-B."""
    btp = pack("!HH", port, 0) + facilities
    common = pack("!BBBBHBB", 0x20, 0x50, 0x02, 0, len(btp), 1, 0)
    source_vector = bytes.fromhex("0000020000000001") + pack("!IiiHH", 100, LATITUDE, LONGITUDE, 0, 810)
    return common + source_vector + bytes(4) + btp


def frame(port, facilities, *, mac=MAC_QOS):
    """Add the MAC, LLC and unsigned GeoNetworking basic header."""
    return mac + LLC + bytes.fromhex("11000501") + common_payload(port, facilities)


def beacon_frame():
    """Construct an unsigned GeoNetworking Beacon with no transport payload."""
    common = pack("!BBBBHBB", 0x00, 0x10, 0x02, 0, 0, 1, 0)
    vector = pack("!8sIiiHH", bytes.fromhex("0000020000000001"), 100, LATITUDE, LONGITUDE, 0, 810)
    return MAC_QOS + LLC + bytes.fromhex("11000501") + common + vector


def security_frame(content):
    envelope = ITS_IEEE1609_2.Ieee1609Dot2.Ieee1609Dot2Data.to_oer({
        "protocolVersion": 3, "content": content,
    })
    return MAC_QOS + LLC + bytes.fromhex("12000501") + envelope


def _signed_frame(payload, with_certificate):
    signature = ("ecdsaNistP256Signature", {"rSig": ("x-only", b"\x11" * 32), "sSig": b"\x22" * 32})
    if with_certificate:
        signer = ("certificate", [{
            "version": 3, "type": "explicit", "issuer": ("self", "sha256"),
            "toBeSigned": {
                "id": ("none", 0), "cracaId": bytes(3), "crlSeries": 0,
                "validityPeriod": {"start": 100, "duration": ("hours", 24)},
                "verifyKeyIndicator": ("verificationKey", ("ecdsaNistP256", ("compressed-y-0", b"\x33" * 32))),
            },
            "signature": signature,
        }])
    else:
        signer = ("digest", bytes.fromhex("0123456789abcdef"))
    return security_frame(("signedData", {
        "hashId": "sha256", "tbsData": {
            "payload": {"data": {"protocolVersion": 3, "content": ("unsecuredData", payload)}},
            "headerInfo": {"psid": 36, "generationTime": 9007199254740993},
        }, "signer": signer, "signature": signature,
    }))


def fixtures():
    """Return ordered receiver, label and payload tuples for a clean lab run."""
    cam = _cam()
    signed_digest = _signed_frame(common_payload(2001, cam), False)
    return [
        ("front", "cam", frame(2001, cam)),
        ("rear", "denm", frame(2002, _denm())),
        ("front", "mapem", frame(2003, _mapem())),
        ("front", "spatem", frame(2004, _spatem())),
        ("rear", "srem", frame(2007, _srem())),
        ("front", "ssem", frame(2008, _ssem())),
        ("rear", "signed-digest", signed_digest),
        ("rear", "signed-certificate", _signed_frame(common_payload(2001, cam), True)),
        ("rear", "duplicate", signed_digest),
        ("front", "malformed", b"\x00\xff\x00bad"),
        ("rear", "unknown", frame(65535, b"\x00\xff\x00")),
    ]


def native_fixtures(now_us=None):
    """Return additional synthetic reports for a disposable native map test."""
    now_us = time_ns() // 1000 if now_us is None else now_us
    # This fixture describes contemporary events, after the 2017 leap second.
    its_now = now_us // 1000 - 1_072_915_200_000 + 5_000
    detection = its_now - 15_000
    north, south = "fixture-north", "fixture-south"
    rsu = frame(2001, _cam(12310, 15, _position(LATITUDE - 45_000, LONGITUDE - 65_000)))
    hazard = _position(LATITUDE - 60_000, LONGITUDE + 82_000)
    unavailable = _position(900_000_001)
    return [
        (north, "rsu", rsu),
        (south, "rsu-repeat", rsu),
        (north, "mapem", frame(2003, _mapem(multiple=True))),
        (north, "spatem", frame(2004, _spatem())),
        (north, "hazard", frame(2002, _denm(detection, detection, hazard, duration=None))),
        (south, "hazard-update", frame(2002, _denm(
            detection, its_now - 10_000, _position(LATITUDE - 65_000, LONGITUDE + 87_000), duration=None,
        ))),
        (south, "hazard-cause", frame(2002, _denm(
            detection, its_now - 9_000, _position(LATITUDE - 65_000, LONGITUDE + 87_000),
            duration=None, cause=2,
        ))),
        (south, "hazard-end", frame(2002, _denm(detection, its_now - 5_000, unavailable, termination="isCancellation"))),
        (north, "mobile", frame(2001, _cam(position=_position(LATITUDE + 20_000, LONGITUDE - 21_000)))),
        (south, "mobile-update", frame(2001, _cam(position=_position(LATITUDE + 22_000, LONGITUDE - 20_000)))),
        (south, "mobile-other", frame(2001, _cam(STATION + 2, position=_position(LATITUDE + 34_000, LONGITUDE - 10_000)))),
        (north, "positionless", frame(2001, _cam(position=unavailable))),
    ]
