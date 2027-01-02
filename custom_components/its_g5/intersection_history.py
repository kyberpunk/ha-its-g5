"""Bounded archive reads for SPATEM replay and historical MAPEM provenance."""

import json
import time
from collections import defaultdict

from .native_locations import SECOND_US

WINDOW_US = 60 * SECOND_US
HOLD_US = 2 * SECOND_US
_SOURCE_LIMIT = 5000

_SIGNAL_WINDOW = """
    FROM packets p JOIN packet_references r ON r.packet_id = p.id AND r.kind = 'intersection'
    WHERE p.message_type = 'SPATEM' AND p.receiver = ?
        AND p.received_us >= ? AND p.received_us < ?
        AND r.intersection_id = ? AND r.region IS ?
        AND r.fields -> '$.signal_states' IS NOT NULL
"""



def _sources(db, receiver, region, intersection, first, last):
    rows = db.execute("""
        WITH candidates AS (
            SELECT p.id AS packet_id, p.received_us, p.station_id, r.ordinal AS "index", r.revision,
                r.fields ->> '$.layout_key' AS layout_key,
                (p.received_us, p.id) < (?, ?) AS baseline
            FROM packet_references r JOIN packets p ON p.id = r.packet_id
            WHERE r.intersection_id = ? AND r.region IS ? AND r.kind = 'intersection'
                AND p.receiver = ? AND p.message_type = 'MAPEM' AND (p.received_us, p.id) < (?, ?)
        ), entries AS (
            SELECT *, count(*) OVER (PARTITION BY packet_id, revision) AS duplicates
            FROM candidates
        ), ranked AS (
            SELECT *, row_number() OVER (
                PARTITION BY station_id, revision, baseline ORDER BY received_us DESC, packet_id DESC, "index"
            ) AS rank
            FROM entries
        )
        SELECT packet_id, received_us, station_id, "index", revision, layout_key, duplicates
        FROM ranked WHERE NOT baseline OR rank = 1
        ORDER BY received_us, packet_id, "index" LIMIT ?
        """, (*first, intersection, region, receiver, *last, _SOURCE_LIMIT + 1))
    return [dict(row) for row in rows]


def _match(reports, sources):
    """Sweep both batches in arrival order, retaining the newest layout per publisher and revision."""
    states = defaultdict(dict)
    position = 0
    for report in reports:
        when = (report["received_us"], report["packet_id"])
        while position < len(sources) and (sources[position]["received_us"], sources[position]["packet_id"]) < when:
            candidate = sources[position]
            states[candidate["revision"]][candidate["station_id"]] = candidate
            position += 1
        candidates = states[report["revision"]]
        values = list(candidates.values())
        if report["entries"] != 1:
            report["reason"] = "This signal packet repeats the intersection identity."
        elif len(sources) > _SOURCE_LIMIT:
            report["reason"] = "Too many layout changes in this window. Movement coloring is unavailable."
        elif not values:
            report["reason"] = "No earlier MAPEM with the matching intersection revision."
        elif any(value["duplicates"] > 1 for value in values):
            report["reason"] = "An earlier MAPEM repeats the intersection identity."
        elif any(value["layout_key"] is None for value in values):
            report["reason"] = "An earlier MAPEM is awaiting layout indexing."
        elif len({value["layout_key"] for value in values}) != 1:
            report["reason"] = "Earlier MAPEM senders disagree on the layout."
        else:
            chosen = max(values, key=lambda value: (value["received_us"], value["packet_id"]))
            report["source"] = {key: chosen[key] for key in ("packet_id", "index", "layout_key", "station_id")}


def _anchor(db, packet_id, index):
    anchor = db.execute("""
        SELECT p.receiver, p.received_us, p.message_type, p.station_id, r.region, r.intersection_id
        FROM packets p LEFT JOIN packet_references r
            ON r.packet_id = p.id AND r.kind = 'intersection' AND r.ordinal = ?
        WHERE p.id = ?
        """, (index, packet_id)).fetchone()
    if anchor is None:
        raise FileNotFoundError
    if anchor["intersection_id"] is None or anchor["message_type"] not in ("MAPEM", "SPATEM"):
        raise ValueError("This packet has no matching intersection entry.")
    return anchor


def adjacent_signal(db, packet_id, index, start, end, station, cursor, direction):
    """Seek directly across minute boundaries and gaps using the archive tuple order."""
    if not 0 <= start < end:
        raise ValueError("Choose a valid recording interval.")
    anchor = _anchor(db, packet_id, index)
    sender = station if station is not None else anchor["station_id"] if anchor["message_type"] == "SPATEM" else None
    if sender is None:
        return None
    operator, order = ("<", "DESC") if direction == "previous" else (">", "ASC")
    row = db.execute("""
        SELECT p.id AS packet_id, p.received_us
        """ + _SIGNAL_WINDOW + f"""
        AND p.station_id = ? AND (p.received_us, p.id) {operator} (?, ?)
        ORDER BY p.received_us {order}, p.id {order} LIMIT 1
        """, (anchor["receiver"], start, end, anchor["intersection_id"], anchor["region"], sender, *cursor)).fetchone()
    return dict(row) if row else None


def signal_window(db, packet_id, index, start, end, station, limit, cursor, since=None):
    if not 0 <= start < end or end - start > WINDOW_US:
        raise ValueError("Choose a signal window of up to 60 seconds.")
    if since is not None and not start <= since < end:
        raise ValueError("The live increment must be inside the signal window.")
    anchor = _anchor(db, packet_id, index)
    receiver, region, intersection = (anchor[key] for key in ("receiver", "region", "intersection_id"))
    args = (receiver, max(0, start - HOLD_US), end, intersection, region)
    senders = [row[0] for row in db.execute(
        "SELECT DISTINCT p.station_id " + _SIGNAL_WINDOW + " ORDER BY p.station_id", args) if row[0] is not None]
    chosen = station if station is not None else anchor["station_id"] if anchor["message_type"] == "SPATEM" else (
        senders[0] if len(senders) == 1 else None
    )
    items = []
    next_cursor = None
    if chosen is not None:
        bounds = cursor or (max(0, start - HOLD_US) if since is None else since, 0)
        rows = list(db.execute("""
            SELECT p.id AS packet_id, p.received_us, p.station_id, min(r.ordinal) AS entry,
                count(*) AS entries, r.fields, r.revision
            """ + _SIGNAL_WINDOW + """
            AND p.station_id = ? AND (p.received_us, p.id) > (?, ?)
            GROUP BY p.id
            ORDER BY p.received_us, p.id LIMIT ?
            """, (*args, chosen, *bounds, limit + 1)))
        items = [dict(row) for row in rows[:limit]]
        if items:
            first, last = [(item["received_us"], item["packet_id"]) for item in (items[0], items[-1])]
            _match(items, _sources(db, receiver, region, intersection, first, last))
            for report in items:
                fields = json.loads(report.pop("fields"))
                report["groups"] = fields["signal_states"] if report.pop("entries") == 1 else []
                if clock := fields.get("signal_clock"):
                    report["clock"] = clock
            if len(rows) > limit:
                next_cursor = last
    return {"items": items, "cursor": next_cursor, "senders": senders, "sender": chosen,
            "region": region, "intersection_id": intersection, "server_time_us": time.time_ns() // 1000}
