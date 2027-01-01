"""MAPEM summaries and WGS84 lane layouts from the ETSI DSRC ASN.1 values."""

import json
from collections import Counter
from hashlib import sha256
from math import cos, degrees, radians, sin, sqrt

_XY = {f"node-XY{number}" for number in range(1, 7)}
_MANEUVER_NAMES = (
    "Straight", "Left", "Right", "U-turn", "Left on red", "Right on red",
    "Lane change", "No stopping", "Yield", "Stop", "Caution",
)


def _members(bits, names):
    value, length = bits
    return [name for index, name in enumerate(names[:length]) if value & (1 << (length - index - 1))]


def _position(value, longitude_key):
    lat, lon = value.get("lat"), value.get(longitude_key)
    if type(lat) is int and type(lon) is int and abs(lat) <= 900_000_000 and abs(lon) <= 1_800_000_000:
        return [lat / 1e7, (lon / 1e7 + 180) % 360 - 180]
    return None


def _offset(position, east_cm, north_cm):
    """Short tangent offsets on WGS84 using meridional and prime-vertical radii."""
    lat, lon = position
    a, e2 = 6378137, 0.0066943799901413165
    scale = sqrt(1 - e2 * sin(radians(lat)) ** 2)
    latitude = lat + degrees(north_cm * .01 * scale ** 3 / (a * (1 - e2)))
    parallel = cos(radians((lat + latitude) / 2))
    if abs(latitude) >= 90 or parallel < 1e-10:
        return None
    longitude = lon + degrees(east_cm * .01 * scale / (a * parallel))
    return [latitude, (longitude + 180) % 360 - 180]


def _path(lane, origin):
    choice, nodes = lane["nodeList"]
    if choice != "nodes":
        reason = "Computed lane geometry is unsupported." if choice == "computed" else "Unsupported node list."
        return [], reason
    point = origin
    points = []
    for node in nodes:
        kind, delta = node["delta"]
        if kind == "node-LatLon":
            point = _position(delta, "lon")
        elif kind in _XY and point is not None:
            point = _offset(point, delta["x"], delta["y"])
        else:
            return [], "A node or its reference position is unavailable."
        if point is None:
            return [], "A node position is unavailable."
        points.append(point)
    if len({tuple(point) for point in points}) < 2:
        return [], "The lane has fewer than two distinct positions."
    return points, None


def _lane_type(lane):
    return lane["laneAttributes"]["laneType"][0]


def _link_status(connection, lanes):
    if "remoteIntersection" in connection:
        return "remote"
    count = lanes[connection["connectingLane"]["lane"]]
    return {0: "unresolved", 1: "local"}.get(count, "ambiguous")


def _identity(value):
    return {"region": value.get("region"), "intersection_id": value["id"]}


def _summary(geometry, index, lanes, counts):
    links = [link for lane in lanes for link in lane.get("connectsTo", ())]
    groups = {link["signalGroup"] for link in links if 0 < link.get("signalGroup", 0) < 255}
    # Hash the complete intersection, including extension and unsupported values. An
    # unequal digest is never used as evidence that movement assignments agree.
    encoded = json.dumps(geometry, sort_keys=True, separators=(",", ":"), default=_encode_open_type)
    return {
        "kind": "intersection", **_identity(geometry["id"]), "index": index,
        "revision": geometry["revision"], "name": geometry.get("name"),
        "lane_count": len(lanes), "connection_count": len(links),
        "resolved_connection_count": sum(_link_status(link, counts) == "local" for link in links),
        "signal_group_count": len(groups), "lane_types": dict(Counter(map(_lane_type, lanes))),
        "layout_key": sha256(encoded.encode()).hexdigest(),
    }


def _encode_open_type(value):
    if isinstance(value, bytes):
        return {"hex": value.hex()}
    raise TypeError(type(value).__name__)


def _lane(lane, origin, counts):
    path, reason = _path(lane, origin)
    links = []
    for connection in lane.get("connectsTo", ()):
        target = connection["connectingLane"]
        links.append({
            "from_lane": lane["laneID"], "to_lane": target["lane"],
            "maneuvers": _members(target.get("maneuver", (0, 0)), _MANEUVER_NAMES),
            "signal_group": connection.get("signalGroup"),
            "connection_id": connection.get("connectionID"), "restriction_class": connection.get("userClass"),
            "remote_intersection": _identity(connection["remoteIntersection"]) if "remoteIntersection" in connection else None,
            "target_status": _link_status(connection, counts),
        })
    return {
        "lane_id": lane["laneID"], "name": lane.get("name"), "type": _lane_type(lane),
        "directions": _members(lane["laneAttributes"]["directionalUse"], ("ingress", "egress")),
        "ingress_approach": lane.get("ingressApproach"), "egress_approach": lane.get("egressApproach"),
        "maneuvers": _members(lane.get("maneuvers", (0, 0)), _MANEUVER_NAMES),
        "path": path, "path_status": "available" if path else "unavailable", "path_reason": reason,
        "connections": links,
    }


def intersections(message, full=False):
    """Yield a compact reference, and optionally a complete layout, per source entry."""
    for index, geometry in enumerate(message.get("intersections", ())):
        lanes = geometry["laneSet"]
        counts = Counter(lane["laneID"] for lane in lanes)
        summary = _summary(geometry, index, lanes, counts)
        layout = None
        if full:
            origin = _position(geometry["refPoint"], "long")
            layout = {
                **summary, "reference_point": origin, "message_revision": message["msgIssueRevision"],
                "lane_width_cm": geometry.get("laneWidth"),
                "speed_limits": [{"type": value["type"], "speed_cms": value["speed"] * 2}
                                 for value in geometry.get("speedLimits", ()) if value["speed"] < 8191],
                "lanes": [_lane(lane, origin, counts) for lane in lanes],
            }
        yield summary, layout
