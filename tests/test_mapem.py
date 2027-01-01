"""Centerline projection and preservation of reported lane links."""
from copy import deepcopy

import pytest

from custom_components.its_g5.decoder import decode
from custom_components.its_g5.mapem import intersections
from tools.fixtures import _lane, _mapem, frame


def _node(choice, **values):
    return {"delta": (choice, values)}


def test_projected_fixture_matches_independent_wgs84():
    payload = frame(2003, _mapem(multiple=True))
    full = decode(payload)
    assert full["references"] == decode(payload, include_tree=False)["references"]
    one, two = full["intersection_layouts"]
    assert [one["intersection_id"], two["intersection_id"]] == [2501, 2502]
    assert [one["signal_group_count"], two["signal_group_count"]] == [1, 1]
    lane = one["lanes"][0]
    # GeographicLib Direct reference, to less than 2 cm at this latitude.
    assert lane["path"][0] == pytest.approx([50.12349266105427, 14.456798788575744], abs=1e-7)
    assert lane["path"][1] == pytest.approx([50.1235286221087, 14.456796691022229], abs=1e-7)
    assert lane["connections"][0]["maneuvers"] == []


def test_nodes_reserved_groups_and_missing_local_targets():
    lane = _lane(1, True, 400)
    lane["laneAttributes"]["directionalUse"] = (3, 2)
    lane["nodeList"] = ("nodes", [
        _node("node-LatLon", lat=840000000, lon=1799998000),
        *(_node(f"node-XY{form}", x=0, y=0) for form in range(1, 7)),
        _node("node-XY2", x=1000, y=-200),
        _node("node-XY1", x=-200, y=300),
    ])
    lane["connectsTo"] = [
        {"connectingLane": {"lane": 2, "maneuver": (1024, 12)}, "signalGroup": 0},
        {"connectingLane": {"lane": 2}, "remoteIntersection": {"id": 99}, "signalGroup": 255},
        {"connectingLane": {"lane": 3}, "signalGroup": 7},
        {"connectingLane": {"lane": 2}, "signalGroup": 7},
    ]
    computed = _lane(2, False, -400)
    computed["nodeList"] = ("computed", {"referenceLaneId": 2})
    geometry = {"id": {"id": 3}, "revision": 0, "refPoint": {"lat": 900000001, "long": 0},
                "laneSet": [lane, computed, deepcopy(computed)]}
    result = next(intersections({"msgIssueRevision": 1, "intersections": [geometry]}, full=True))
    summary, layout = result
    assert (summary["connection_count"], summary["resolved_connection_count"], summary["signal_group_count"]) == (4, 0, 1)
    first, second, _ = layout["lanes"]
    assert first["directions"] == ["ingress", "egress"]
    assert first["path"][-2] == pytest.approx([83.99998209128844, -179.99934345463825], abs=1e-7)
    assert first["path"][-1] == pytest.approx([84.0000089533307, -179.9995147644747], abs=1e-7)
    assert [link["target_status"] for link in first["connections"]] == ["ambiguous", "remote", "unresolved", "ambiguous"]
    assert first["connections"][0]["signal_group"] == 0
    assert first["connections"][0]["maneuvers"] == ["Left"]
    assert second["path_status"] == "unavailable"
    lane["nodeList"][1].append(_node("node-LatLon", lat=900000001, lon=0))
    assert next(intersections({"msgIssueRevision": 1, "intersections": [geometry]}, full=True))[1]["lanes"][0]["path"] == []
