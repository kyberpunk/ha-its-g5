"""SQLite archive for committed MQTT receptions and their projections."""

from __future__ import annotations

import json
import math
import sqlite3
from collections import defaultdict
from pathlib import Path

from .const import PAGE_LIMIT
from .intersection_history import adjacent_signal, signal_window
from .message_summary import message_summary
from .native_locations import DAY_US, MOBILE_STATION_TYPES, SECOND_US, Locations, distance_squared

_TRAIL_SENDERS = 20
_TRAIL_SAMPLES = 300
_TRAIL_WINDOW_US = 30 * SECOND_US
_TRAIL_GAP_US = 5 * SECOND_US

_V5_DECODE_REFRESH = """
    version IN ('1.0.0', '1.0.1') AND (
        (message_type = 'SPATEM' AND state IN ('complete', 'partial'))
        OR (state = 'malformed' AND error = 'unexpected_frame_trailer')
    )
"""

_V6_DECODE_REFRESH = f"""
    ({_V5_DECODE_REFRESH}) OR (
        version IN ('1.0.0', '1.0.1', '1.0.2')
        AND message_type = 'CAM' AND state IN ('complete', 'partial')
    )
"""

_V7_DECODE_REFRESH = f"""
    ({_V6_DECODE_REFRESH}) OR (
        version IN ('1.0.0', '1.0.1', '1.0.2', '1.0.3')
        AND message_type = 'MAPEM' AND state IN ('complete', 'partial')
    )
"""

_V8_DECODE_REFRESH = f"""
    ({_V7_DECODE_REFRESH}) OR (
        version IN ('1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4')
        AND state = 'unsupported' AND error = 'unsupported_transport'
    )
"""

_V9_DECODE_REFRESH = f"""
    ({_V8_DECODE_REFRESH}) OR (
        version IN ('1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4', '1.0.5')
        AND state = 'unsupported' AND error = 'unsupported_btp_port'
    )
"""

_V10_DECODE_REFRESH = f"""
    ({_V9_DECODE_REFRESH}) OR (
        version = '1.0.6' AND message_type = 'IVIM' AND state IN ('complete', 'partial')
    )
"""

_NEEDS_DECODE_REFRESH = f"""
    ({_V10_DECODE_REFRESH}) OR (
        version IN ('1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4', '1.0.5', '1.0.6', '1.0.7')
        AND message_type = 'SPATEM' AND state IN ('complete', 'partial')
    )
"""

_MIGRATIONS = (
    """
    CREATE TABLE receivers (
        receiver TEXT PRIMARY KEY,
        first_received_us INTEGER,
        last_received_us INTEGER,
        packet_count INTEGER NOT NULL DEFAULT 0,
        online INTEGER CHECK (online IN (0, 1)),
        status_received_us INTEGER
    );
    CREATE TABLE packets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        receiver TEXT NOT NULL REFERENCES receivers(receiver),
        topic TEXT NOT NULL,
        received_us INTEGER NOT NULL,
        payload BLOB NOT NULL,
        byte_length INTEGER NOT NULL,
        capture_time,
        capture_time_units TEXT,
        capture_clock TEXT,
        capture_origin TEXT,
        receiver_latitude REAL,
        receiver_longitude REAL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (
            state IN ('complete', 'partial', 'unsupported', 'malformed', 'pending')
        ),
        error TEXT,
        version TEXT,
        message_type TEXT,
        message_id INTEGER,
        protocol_version INTEGER,
        station_id INTEGER,
        station_type INTEGER,
        security TEXT NOT NULL DEFAULT 'indeterminate',
        summary TEXT,
        link_type INTEGER,
        frame_offset INTEGER,
        frame_length INTEGER
    );
    CREATE INDEX packets_time ON packets(received_us DESC, id DESC);
    CREATE INDEX packets_receiver_time ON packets(receiver, received_us DESC, id DESC);
    CREATE INDEX packets_station_time ON packets(station_id, received_us DESC, id DESC);
    CREATE INDEX packets_type_time ON packets(message_type, received_us DESC, id DESC);
    CREATE INDEX packets_pending ON packets(id) WHERE state = 'pending';

    CREATE TABLE locations (
        id INTEGER PRIMARY KEY,
        packet_id INTEGER NOT NULL REFERENCES packets(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        role TEXT NOT NULL,
        latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
        longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
        region INTEGER,
        intersection_id INTEGER,
        revision INTEGER,
        UNIQUE (packet_id, ordinal)
    );
    CREATE INDEX locations_intersection ON locations(intersection_id, region, revision, packet_id);

    CREATE TABLE packet_references (
        packet_id INTEGER NOT NULL REFERENCES packets(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        kind TEXT NOT NULL,
        region INTEGER,
        intersection_id INTEGER,
        revision INTEGER,
        fields TEXT NOT NULL,
        PRIMARY KEY (packet_id, ordinal)
    );
    CREATE INDEX references_intersection ON packet_references(intersection_id, region, packet_id);

    CREATE TABLE archive_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    INSERT INTO archive_state (key, value) VALUES ('write_probe', 0);
    CREATE TRIGGER count_packet_insert AFTER INSERT ON packets BEGIN
        INSERT INTO archive_state (key, value) VALUES (NEW.state, 1)
        ON CONFLICT (key) DO UPDATE SET value = value + 1;
    END;
    CREATE TRIGGER count_packet_delete AFTER DELETE ON packets BEGIN
        UPDATE archive_state SET value = value - 1 WHERE key = OLD.state;
    END;
    CREATE TRIGGER count_packet_state AFTER UPDATE OF state ON packets
    WHEN OLD.state != NEW.state BEGIN
        UPDATE archive_state SET value = value - 1 WHERE key = OLD.state;
        INSERT INTO archive_state (key, value) VALUES (NEW.state, 1)
        ON CONFLICT (key) DO UPDATE SET value = value + 1;
    END;
    """,
    """
    CREATE INDEX IF NOT EXISTS packets_map_sources ON packets(receiver, station_id, received_us DESC, id DESC)
        WHERE message_type = 'MAPEM';
    CREATE INDEX IF NOT EXISTS locations_packet_intersection ON locations(packet_id, role, intersection_id, region, revision);
    """,
    """
    CREATE TABLE denm_cutoffs (
        action TEXT PRIMARY KEY,
        reference_ms INTEGER NOT NULL,
        until_us INTEGER NOT NULL,
        packet_id INTEGER NOT NULL,
        archive_ceiling INTEGER NOT NULL,
        blocked INTEGER NOT NULL
    );
    CREATE INDEX denm_cutoffs_expiry ON denm_cutoffs(until_us, action);
    CREATE TRIGGER remember_deleted_denm BEFORE DELETE ON packets
    WHEN OLD.message_type = 'DENM' AND OLD.topic NOT GLOB 'lab/*' BEGIN
        INSERT INTO denm_cutoffs(action, reference_ms, until_us, packet_id, archive_ceiling, blocked)
            SELECT printf('%d:%d', fields ->> 'originating_station_id', fields ->> 'sequence_number'),
                fields ->> 'reference_time', 1072915200000000 + (fields ->> 'reference_time') * 1000 + 86400000000,
                OLD.id, (SELECT seq FROM sqlite_sequence WHERE name = 'packets'),
                (fields ->> 'termination') IS NOT NULL OR NOT EXISTS (
                    SELECT 1 FROM locations l WHERE l.packet_id = OLD.id AND l.role = 'event'
                )
            FROM packet_references
            WHERE packet_id = OLD.id AND kind = 'denm_action'
                AND (fields ->> 'originating_station_id') BETWEEN 0 AND 4294967295
                AND (fields ->> 'sequence_number') BETWEEN 0 AND 65535
                AND (fields ->> 'reference_time') >= 0
                AND 1072915200000000 + (fields ->> 'reference_time') * 1000
                    BETWEEN unixepoch('now') * 1000000 - 86400000000 AND OLD.received_us + 65000000
            ON CONFLICT(action) DO UPDATE SET reference_ms = excluded.reference_ms, until_us = excluded.until_us,
                packet_id = excluded.packet_id, archive_ceiling = excluded.archive_ceiling, blocked = excluded.blocked
            WHERE (excluded.reference_ms, excluded.blocked, excluded.packet_id)
                > (denm_cutoffs.reference_ms, denm_cutoffs.blocked, denm_cutoffs.packet_id);
    END;
    """,
    """
    UPDATE packets SET state = 'pending', error = NULL, version = NULL, summary = NULL
    WHERE state = 'malformed' AND error = 'unexpected_frame_trailer' AND version = '1.0.0';
    """,
    f"""
    CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_V5_DECODE_REFRESH};
    """,
    f"""
    DROP INDEX packets_decode_refresh;
    CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_V6_DECODE_REFRESH};
    """,
    f"""
    DROP INDEX IF EXISTS packets_decode_refresh;
    CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_V7_DECODE_REFRESH};
    """,
    f"""
    DROP INDEX packets_decode_refresh;
    CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_V8_DECODE_REFRESH};
    """,
    f"""
    DROP INDEX packets_decode_refresh;
    CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_V9_DECODE_REFRESH};
    """,
    f"""
    DROP INDEX packets_decode_refresh;
    CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_V10_DECODE_REFRESH};
    """,
    f"""
    DROP INDEX packets_decode_refresh;
    CREATE INDEX packets_decode_refresh ON packets(id) WHERE {_NEEDS_DECODE_REFRESH};
    """,
)

_INSERT_PACKET = """
    INSERT INTO packets (
        receiver, topic, received_us, payload, byte_length, capture_time, capture_time_units,
        capture_clock, capture_origin, receiver_latitude, receiver_longitude
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
"""
_UPSERT_RECEIVER = """
    INSERT INTO receivers (receiver, first_received_us, last_received_us, packet_count)
    VALUES (?, ?, ?, 1)
    ON CONFLICT (receiver) DO UPDATE SET
        first_received_us = min(coalesce(first_received_us, excluded.first_received_us), excluded.first_received_us),
        last_received_us = max(coalesce(last_received_us, excluded.last_received_us), excluded.last_received_us),
        packet_count = packet_count + 1
"""
_UPSERT_STATUS = """
    INSERT INTO receivers (receiver, online, status_received_us) VALUES (?, ?, ?)
    ON CONFLICT (receiver) DO UPDATE SET
        online = excluded.online, status_received_us = excluded.status_received_us
    WHERE status_received_us IS NULL OR status_received_us <= excluded.status_received_us
"""
_DECODE_COLUMNS = (
    "state", "error", "version", "message_type", "message_id", "protocol_version",
    "station_id", "station_type", "security", "summary", "link_type", "frame_offset", "frame_length",
)
_PACKET_COLUMNS = (
    "id", "receiver", "topic", "received_us", "byte_length", "capture_time", "capture_time_units",
    "capture_clock", "capture_origin", "receiver_latitude", "receiver_longitude", *_DECODE_COLUMNS,
)
_P_PUBLIC = ", ".join(f"p.{column}" for column in _PACKET_COLUMNS)


def _signal_intersections(packet_id, message_type, matching=""):
    return f"""
        CASE WHEN {message_type} = 'SPATEM' THEN (
            SELECT json_group_array(json_object(
                'intersection_id', r.intersection_id, 'region', r.region, 'index', r.ordinal, 'revision', r.revision,
                'groups', r.fields -> '$.signal_states', 'clock', r.fields -> '$.signal_clock'
            ) ORDER BY r.ordinal)
            FROM packet_references r
            WHERE r.packet_id = {packet_id} AND r.kind = 'intersection'
                AND r.fields -> '$.signal_states' IS NOT NULL {matching}
        ) END AS signal_intersections
    """


def _unpack_signals(rows):
    for row in rows:
        if reports := row.pop("signal_intersections", None):
            reports = json.loads(reports)
            if reports:
                for report in reports:
                    if report["clock"] is None:
                        del report["clock"]
                row["signal_intersections"] = reports
    return rows


# Resolve timestamped reports by their reported time first. When a report
# lacks a timestamp, compare its receipt time to the timestamped winner.
_MAP_IVIM_LATEST = """
    ivi_reports AS (
        SELECT p.id, p.received_us,
            CASE WHEN r.fields ->> '$.timestamp_us' IS NOT NULL THEN r.fields ->> '$.timestamp' END AS reported,
            (r.fields ->> '$.status') IN ('cancellation', 'negation') AS terminated,
            json_array(p.receiver, r.fields ->> '$.country', r.fields ->> '$.provider',
                r.fields ->> '$.ivi_id') AS ivi_key
        FROM filtered p JOIN packet_references r ON r.packet_id = p.id AND r.kind = 'ivim'
        WHERE p.message_type = 'IVIM'
    ), ivi_by_clock AS (
        SELECT *, row_number() OVER (
            PARTITION BY ivi_key, reported IS NOT NULL
            ORDER BY reported DESC, CASE WHEN reported IS NOT NULL THEN terminated END DESC,
                received_us DESC, id DESC
        ) AS clock_rank
        FROM ivi_reports
    ), ivi_ranked AS (
        SELECT *, row_number() OVER (
            PARTITION BY ivi_key
            ORDER BY received_us DESC, id DESC
        ) AS ivi_rank
        FROM ivi_by_clock WHERE clock_rank = 1
    )
"""

_MAP_IVIM_FILTER = """
    WHERE p.message_type IS NOT 'IVIM' OR p.id IN (
        SELECT id FROM ivi_ranked WHERE ivi_rank = 1 AND NOT terminated
    )
"""

_MAP_OBSERVATIONS = """
    direct AS (
        SELECT l.packet_id, p.received_us, p.receiver, p.station_id, p.message_type,
            l.ordinal, l.role, l.latitude, l.longitude, l.region, l.intersection_id, l.revision,
            0 AS derived, NULL AS source_packet_id, NULL AS source_index, p.station_type, p.security
        FROM filtered p JOIN locations l ON l.packet_id = p.id
        {ivi_filter}
    ), map_origins AS (
        SELECT DISTINCT m.receiver, m.station_id, l.region, l.intersection_id
        FROM packets m JOIN locations l ON l.packet_id = m.id
        WHERE m.message_type = 'MAPEM' AND m.station_id IS NOT NULL AND l.role = 'intersection'
    ), references_to_place AS (
        SELECT p.id AS packet_id, p.received_us, p.receiver, p.station_id, p.message_type,
            r.ordinal, r.region, r.intersection_id, r.revision
        FROM filtered p
        JOIN packet_references r ON r.packet_id = p.id AND r.kind = 'intersection'
        WHERE p.message_type = 'SPATEM' AND NOT EXISTS (
            SELECT 1 FROM locations d INDEXED BY locations_packet_intersection
                WHERE d.packet_id = p.id AND d.role = 'intersection'
                AND d.intersection_id = r.intersection_id AND d.region IS r.region
        )
    ), origin_candidates AS MATERIALIZED (
        SELECT r.*, (
            SELECT l.id FROM packets m JOIN locations l ON l.packet_id = m.id
            WHERE m.message_type = 'MAPEM' AND m.receiver = r.receiver AND m.station_id = origin.station_id
                AND (m.received_us, m.id) < (r.received_us, r.packet_id)
                AND l.intersection_id = r.intersection_id AND l.region IS r.region AND l.role = 'intersection'
                AND (r.revision IS NULL OR l.revision = r.revision)
            ORDER BY m.received_us DESC, m.id DESC, l.ordinal LIMIT 1
        ) AS source_location_id
        FROM references_to_place r JOIN map_origins origin
            ON origin.receiver = r.receiver AND origin.region IS r.region AND origin.intersection_id = r.intersection_id
    ), possible_sources AS (
        SELECT r.packet_id, r.received_us, r.receiver, r.station_id, r.message_type,
            r.ordinal, r.region, r.intersection_id, coalesce(r.revision, l.revision) AS revision,
            l.latitude, l.longitude, m.id AS source_packet_id, m.received_us AS source_received_us,
            source.fields ->> '$.index' AS source_index,
            EXISTS (
                SELECT 1 FROM locations sibling INDEXED BY locations_packet_intersection
                    WHERE sibling.packet_id = m.id AND sibling.id != l.id
                    AND sibling.intersection_id = r.intersection_id AND sibling.region IS r.region
                    AND sibling.role = 'intersection' AND (r.revision IS NULL OR sibling.revision = r.revision)
            ) AS repeated_intersection
        FROM origin_candidates r JOIN locations l ON l.id = r.source_location_id JOIN packets m ON m.id = l.packet_id
        LEFT JOIN packet_references source ON source.packet_id = m.id AND source.ordinal = l.ordinal
            AND source.kind = 'intersection'
    ), compatible_sources AS (
        SELECT *, row_number() OVER (
            intersection_order ORDER BY source_received_us DESC, source_packet_id DESC
        ) AS source_rank,
            min(latitude) OVER intersection_order AS min_latitude,
            max(latitude) OVER intersection_order AS max_latitude,
            min(longitude) OVER intersection_order AS min_longitude,
            max(longitude) OVER intersection_order AS max_longitude,
            max(repeated_intersection) OVER intersection_order AS has_repeated_intersection
        FROM possible_sources
        WINDOW intersection_order AS (PARTITION BY packet_id, ordinal)
    ), observations AS (
        SELECT * FROM direct
        UNION ALL
        SELECT r.packet_id, r.received_us, r.receiver, r.station_id, r.message_type, r.ordinal, 'intersection',
            latitude, longitude, r.region, r.intersection_id, r.revision, 1, source_packet_id, source_index, p.station_type, p.security
        FROM compatible_sources r JOIN filtered p ON p.id = r.packet_id
        WHERE source_rank = 1 AND min_latitude = max_latitude
            AND min_longitude = max_longitude AND NOT has_repeated_intersection
    ), denm AS (
        SELECT p.id, p.receiver, p.received_us,
            json_extract(r.fields, '$.originating_station_id') AS denm_origin,
            json_extract(r.fields, '$.sequence_number') AS denm_sequence,
            json_extract(r.fields, '$.reference_time') AS reference_time,
            json_extract(r.fields, '$.termination') AS termination
        FROM filtered p JOIN packet_references r ON r.packet_id = p.id AND r.kind = 'denm_action'
        WHERE p.message_type = 'DENM'
    ), identified AS (
        SELECT o.*, denm_origin, denm_sequence
        FROM observations o LEFT JOIN denm d ON d.id = o.packet_id AND o.role = 'event'
    )
"""

_MAP_LATEST = """
    , event_states AS (
        SELECT *, row_number() OVER (
            PARTITION BY denm_origin, denm_sequence
            ORDER BY reference_time DESC, termination IS NOT NULL DESC, received_us DESC, id DESC
        ) AS event_rank
        FROM denm WHERE denm_origin IS NOT NULL AND denm_sequence IS NOT NULL
    ), keyed AS (
        SELECT o.*, CASE
            WHEN role = 'station' AND station_id IS NOT NULL
                THEN json_array(o.receiver, role, station_id)
            WHEN role = 'intersection' AND intersection_id IS NOT NULL
                THEN json_array(o.receiver, role, message_type, station_id, region, intersection_id)
            WHEN role = 'event' AND o.denm_origin IS NOT NULL AND o.denm_sequence IS NOT NULL
                THEN json_array(role, o.denm_origin, o.denm_sequence)
            ELSE json_array(o.receiver, role, packet_id, ordinal)
        END AS marker_key
        FROM identified o LEFT JOIN event_states d ON d.id = o.packet_id
        WHERE d.id IS NULL OR (event_rank = 1 AND termination IS NULL)
    ), ranked AS (
        SELECT *, row_number() OVER (
            PARTITION BY marker_key
            ORDER BY received_us DESC, packet_id DESC, ordinal
        ) AS rank FROM keyed
    )
"""

_MAP_EXTENT = """
    , longitudes AS (
        SELECT DISTINCT CASE longitude WHEN 180 THEN -180 ELSE longitude END AS lon FROM eligible
    ), neighbors AS (
        SELECT lon, lead(lon) OVER (ORDER BY lon) AS next_lon, min(lon) OVER () AS first_lon FROM longitudes
    ), gaps AS (
        SELECT lon AS east, coalesce(next_lon, first_lon) AS west,
            coalesce(next_lon, first_lon + 360) - lon AS gap
        FROM neighbors
    ), latitude_extent AS (
        SELECT min(latitude) AS south, max(latitude) AS north, count(*) AS total FROM eligible
    )
    SELECT south, gaps.west, north, gaps.east, total
    FROM latitude_extent LEFT JOIN gaps ON 1 ORDER BY gap DESC, west LIMIT 1
"""


def _coordinates(latitude, longitude):
    return (
        type(latitude) in (float, int)
        and type(longitude) in (float, int)
        and -90 <= latitude <= 90
        and -180 <= longitude <= 180
    )


def _trail_segments(samples, station_type):
    """Split sampled positions in reception order before removing duplicate points."""
    segments = []
    segment = []
    previous_time = None
    previous_type = None
    for sample in samples:
        position = sample["latitude"], sample["longitude"]
        sample_type = sample["station_type"]
        usable = (sample_type in MOBILE_STATION_TYPES and (station_type is None or sample_type == station_type)
                  and _coordinates(*position))
        time = sample["received_us"]
        distance = distance_squared(segment[-1], position) if segment and usable else math.inf
        if segment:
            elapsed = time - previous_time
            # A position is continuous within 30 m plus 100 m/s between receptions.
            if sample_type != previous_type or elapsed > _TRAIL_GAP_US or distance > (30 + 100 * elapsed / SECOND_US) ** 2 or (
                elapsed == 0 and distance > 0
            ):
                if len(segment) > 1:
                    segments.append(segment)
                segment = []
        if usable and (not segment or distance > 0):
            segment.append(position)
        previous_time = time
        previous_type = sample_type
    if len(segment) > 1:
        segments.append(segment)
    return segments


def _where(filters):
    clauses = []
    args = []
    for key in ("receiver", "station_id", "message_type", "security", "state"):
        value = filters.get(key)
        if key == "state" and value is None:
            value = filters.get("decode_state")
        if value is not None:
            clauses.append(f"p.{key} = ?")
            args.append(value)
    for key, operator in (("start_us", ">="), ("end_us", "<")):
        if filters.get(key) is not None:
            clauses.append(f"p.received_us {operator} ?")
            args.append(filters[key])
    if filters.get("ids") is not None:
        ids = tuple(filters["ids"])
        if len(ids) > PAGE_LIMIT:
            raise ValueError(f"Select at most {PAGE_LIMIT} packet IDs.")
        clauses.append(f"p.id IN ({', '.join('?' for _ in ids)})" if ids else "0")
        args.extend(ids)
    lookup = {
        key: filters[key]
        for key in ("intersection_id", "region")
        if filters.get(key) is not None
    }
    if lookup:
        matching = " AND ".join(f"x.{key} = ?" for key in lookup)
        clauses.append(
            f"""(
                    EXISTS (SELECT 1 FROM locations x WHERE x.packet_id = p.id AND {matching})
                    OR EXISTS (SELECT 1 FROM packet_references x WHERE x.packet_id = p.id AND {matching})
                )"""
        )
        args.extend(lookup.values())
        args.extend(lookup.values())
    denm_origin, denm_sequence = filters.get("denm_origin"), filters.get("denm_sequence")
    if denm_origin is not None or denm_sequence is not None:
        if denm_origin is None or denm_sequence is None:
            raise ValueError("Both parts of a DENM action identifier are required.")
        clauses.append("""
            p.message_type = 'DENM' AND EXISTS (
                SELECT 1 FROM packet_references d WHERE d.packet_id = p.id AND d.kind = 'denm_action'
                AND json_extract(d.fields, '$.originating_station_id') = ?
                AND json_extract(d.fields, '$.sequence_number') = ?
            )
        """)
        args.extend((denm_origin, denm_sequence))
    if text := filters.get("search", "").strip():
        text = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        columns = ("receiver", "topic", "summary", "message_type", "station_id", "id")
        matching = " OR ".join(f"CAST(p.{column} AS TEXT) LIKE ? ESCAPE '\\'" for column in columns)
        clauses.append(f"({matching})")
        args.extend([f"%{text}%"] * len(columns))
    return " AND ".join(clauses) or "1", args


def _limit(limit):
    return max(1, min(limit, PAGE_LIMIT))


def _page(items, limit):
    result = items[:limit]
    cursor = [result[-1]["received_us"], result[-1]["id"]] if len(items) > limit else None
    return {"items": result, "cursor": cursor}


class Archive:
    """Use from the same serialized executor thread as construction."""

    def __init__(self, path):
        self.path = Path(path)
        self._db = sqlite3.connect(self.path, timeout=5)
        self._db.row_factory = sqlite3.Row
        try:
            self._db.execute("PRAGMA foreign_keys = ON")
            self._db.execute("PRAGMA journal_mode = WAL")
            self._db.execute("PRAGMA synchronous = FULL")
            self._db.execute("PRAGMA wal_autocheckpoint = 1000")
            self._migrate()
        except BaseException:
            self._db.close()
            raise

    def _migrate(self):
        version = self._db.execute("PRAGMA user_version").fetchone()[0]
        if version > len(_MIGRATIONS):
            raise sqlite3.DatabaseError("This archive requires a newer ITS-G5 Explorer version.")
        for number, script in enumerate(_MIGRATIONS[version:], version + 1):
            self._db.executescript(f"BEGIN IMMEDIATE;\n{script}\nPRAGMA user_version = {number};\nCOMMIT;")

    def close(self):
        self._db.close()

    def write_probe(self):
        with self._db:
            self._db.execute("UPDATE archive_state SET value = 1 - value WHERE key = 'write_probe'")

    def insert_many(self, records):
        ids = []
        with self._db:
            for record in records:
                receiver = record["receiver"]
                received_us = record["received_us"]
                payload = record["payload"]
                self._db.execute(_UPSERT_RECEIVER, (receiver, received_us, received_us))
                row = self._db.execute(_INSERT_PACKET, (
                    receiver, record["topic"], received_us, payload, len(payload), record.get("capture_time"),
                    record.get("capture_time_units"), record.get("capture_clock"), record.get("capture_origin"),
                    record.get("receiver_latitude"), record.get("receiver_longitude"),
                ))
                ids.append(row.lastrowid)
        return ids

    def record_status(self, receiver, online, received_us):
        with self._db:
            self._db.execute(_UPSERT_STATUS, (receiver, online, received_us))

    def receivers(self):
        rows = self._rows("SELECT * FROM receivers ORDER BY receiver")
        for row in rows:
            if row["online"] is not None:
                row["online"] = bool(row["online"])
        return rows

    def pending(self, limit=100):
        """Decode new captures first, then refresh older records in bounded batches."""
        limit = _limit(limit)
        select = "SELECT id, receiver, topic, received_us, payload, state FROM packets WHERE"
        received = self._rows(f"{select} state = 'pending' ORDER BY id LIMIT ?", (limit,))
        return received or self._rows(
            f"{select} {_NEEDS_DECODE_REFRESH} ORDER BY id LIMIT ?", (limit,),
        )

    def save_decode(self, packet_id, result):
        metadata = {"security": "indeterminate", **result}
        values = [metadata.get(column) for column in _DECODE_COLUMNS]
        assignments = ", ".join(f"{column} = ?" for column in _DECODE_COLUMNS)
        with self._db:
            changed = self._db.execute(f"UPDATE packets SET {assignments} WHERE id = ?", (*values, packet_id))
            if not changed.rowcount:
                return False
            self._db.execute("DELETE FROM locations WHERE packet_id = ?", (packet_id,))
            self._db.execute("DELETE FROM packet_references WHERE packet_id = ?", (packet_id,))
            self._db.executemany("""
                INSERT INTO locations (packet_id, ordinal, role, latitude, longitude, region, intersection_id, revision)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """, (
                    (packet_id, entry.get("index", ordinal), entry["role"], entry["latitude"], entry["longitude"], entry.get("region"),
                     entry.get("intersection_id"), entry.get("revision"))
                    for ordinal, entry in enumerate(result.get("locations", ()))
                    if _coordinates(entry.get("latitude"), entry.get("longitude"))
                ),
            )
            self._db.executemany("""
                INSERT INTO packet_references (packet_id, ordinal, kind, region, intersection_id, revision, fields)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """, (
                    (packet_id, ordinal, entry["kind"], entry.get("region"), entry.get("intersection_id"),
                     entry.get("revision"), json.dumps(entry, allow_nan=False, separators=(",", ":")))
                    for ordinal, entry in enumerate(result.get("references", ()))
                ),
            )

        return True

    def contains(self, packet_id):
        return self._db.execute("SELECT 1 FROM packets WHERE id = ?", (packet_id,)).fetchone() is not None

    def detail(self, packet_id):
        rows = self._rows("SELECT * FROM packets WHERE id = ?", (packet_id,))
        if not rows:
            return None
        row = rows[0]
        row["locations"] = self._rows("""
            SELECT role, latitude, longitude, region, intersection_id, revision
            FROM locations WHERE packet_id = ? ORDER BY ordinal
            """, (packet_id,),
        )
        row["references"] = [json.loads(fields) for (fields,) in self._db.execute(
            "SELECT fields FROM packet_references WHERE packet_id = ? ORDER BY ordinal", (packet_id,),
        )]
        return row

    def intersection_signals(self, packet_id, index, start, end, station, limit, cursor, since=None):
        return signal_window(self._db, packet_id, index, start, end, station, _limit(limit), cursor, since)

    def adjacent_signal(self, packet_id, index, start, end, station, cursor, direction):
        return adjacent_signal(self._db, packet_id, index, start, end, station, cursor, direction)

    def native_locations(self, settings, now_us):
        """Reconcile recent projected metadata without loading the captured frames."""
        suppressions = ((row["action"], tuple(row)[1:]) for row in self._db.execute(
            "SELECT action, reference_ms, until_us, packet_id, archive_ceiling, blocked FROM denm_cutoffs WHERE until_us > ?",
            (now_us,),
        ))
        candidates = Locations(settings, suppressions)
        receivers = settings["receivers"]
        allowed = f"AND p.receiver IN ({', '.join('?' for _ in receivers)})" if receivers else ""
        fields = """p.id, p.topic, p.receiver, p.received_us, p.state, p.message_type,
                    p.station_id, p.station_type, l.role, l.latitude, l.longitude, l.region, l.intersection_id"""
        latest_infrastructure = now_us - min(settings["native_map_infrastructure_days"],
                                             settings["retention_days"] or 36500) * DAY_US
        query = """
            WHERE p.message_type = ? AND p.received_us >= ? AND p.topic NOT GLOB 'lab/*'
            {conditions}
            ORDER BY p.received_us, p.id, l.ordinal
        """
        direct = f"SELECT {fields} FROM packets p JOIN locations l ON l.packet_id = p.id AND l.role = ?"
        streams = []
        if settings["native_map_intersections"]:
            streams.append(self._db.execute(direct + query.format(conditions=allowed),
                                            ("intersection", "MAPEM", latest_infrastructure, *receivers)))
        for enabled, station_types, cutoff in (
            ("rsus", "p.station_type = 15", latest_infrastructure),
            ("mobile", "p.station_type BETWEEN 1 AND 11", now_us - settings["native_map_mobile_minutes"] * 60 * SECOND_US),
        ):
            if settings[f"native_map_{enabled}"]:
                streams.append(self._db.execute(direct + query.format(conditions=f"AND {station_types} {allowed}"),
                                                ("station", "CAM", cutoff, *receivers)))
        if settings["native_map_hazards"]:
            streams.append(self._db.execute(f"""
                SELECT {fields}, r.fields FROM packets p
                JOIN packet_references r ON r.packet_id = p.id AND r.kind = 'denm_action'
                LEFT JOIN locations l ON l.packet_id = p.id AND l.role = 'event'
                """ + query.format(conditions=allowed), ("DENM", now_us - DAY_US - 60 * SECOND_US, *receivers)))
        for stream in streams:
            for record in stream:
                row = dict(record)
                result = {**row, "locations": [row] if row["role"] else ()}
                if "fields" in row:
                    result["references"] = [json.loads(row["fields"])]
                candidates.observe(row, result, now_us)
        return candidates

    def query(self, filters, limit=100, cursor=None):
        limit = _limit(limit)
        where, args = _where(filters)
        if cursor is not None:
            where += " AND (p.received_us, p.id) < (?, ?)"
            args.extend(cursor)
        rows = self._rows(f"""
            SELECT {_P_PUBLIC}, {_signal_intersections('p.id', 'p.message_type')}
            FROM packets p WHERE {where}
            ORDER BY p.received_us DESC, p.id DESC LIMIT ?
            """, (*args, limit + 1))
        page = _page(_unpack_signals(rows), limit)
        self._summaries(page["items"], "id")
        return page

    def groups(self, filters, limit=100, cursor=None):
        limit = _limit(limit)
        where, args = _where(filters)
        boundary = " AND (received_us, id) < (?, ?)" if cursor else ""
        rows = self._rows(f"""
            WITH ranked AS (
                SELECT p.id, p.received_us,
                    row_number() OVER (message_group ORDER BY p.received_us DESC, p.id DESC) AS rank,
                    count(*) OVER message_group AS count,
                    min(p.received_us) OVER message_group AS first_received_us
                FROM packets p WHERE {where}
                WINDOW message_group AS (
                    PARTITION BY p.receiver, p.station_id, p.message_type,
                        CASE WHEN p.station_id IS NULL THEN p.id END
                )
            ), page AS (
                SELECT * FROM ranked WHERE rank = 1 {boundary}
                ORDER BY received_us DESC, id DESC LIMIT ?
            )
            SELECT {_P_PUBLIC}, {_signal_intersections('p.id', 'p.message_type')},
                page.count, page.first_received_us, page.received_us AS last_received_us
            FROM page JOIN packets p ON p.id = page.id
            ORDER BY page.received_us DESC, page.id DESC
            """, (*args, *(cursor or ()), limit + 1),
        )
        page = _page(_unpack_signals(rows), limit)
        self._summaries(page["items"], "id")
        return page

    def stations(self, filters, limit=100, cursor=None):
        limit = _limit(limit)
        where, args = _where(filters)
        boundary = " AND (received_us, id) < (?, ?)" if cursor else ""
        rows = self._rows(f"""
            WITH filtered AS (
                SELECT p.id, p.receiver, p.station_id, p.received_us, p.message_type
                FROM packets p WHERE p.station_id IS NOT NULL AND {where}
            ), ranked AS (
                SELECT *, row_number() OVER (PARTITION BY receiver, station_id ORDER BY received_us DESC, id DESC) AS rank
                FROM filtered
            ), page AS (
                SELECT * FROM ranked WHERE rank = 1 {boundary}
                ORDER BY received_us DESC, id DESC LIMIT ?
            )
            SELECT page.id, page.receiver, page.station_id, page.received_us, page.received_us AS last_received_us,
                count(f.id) AS count, min(f.received_us) AS first_received_us,
                group_concat(DISTINCT f.message_type) AS message_types,
                (
                    SELECT json_object('packet_id', f2.id, 'received_us', f2.received_us,
                                       'latitude', l.latitude, 'longitude', l.longitude)
                    FROM filtered f2 JOIN locations l ON l.packet_id = f2.id
                    WHERE f2.receiver = page.receiver AND f2.station_id = page.station_id AND l.role = 'station'
                    ORDER BY f2.received_us DESC, f2.id DESC, l.ordinal LIMIT 1
                ) AS position
            FROM page JOIN filtered f USING (receiver, station_id)
            GROUP BY page.id ORDER BY page.received_us DESC, page.id DESC
            """, (*args, *(cursor or ()), limit + 1),
        )
        for row in rows:
            row["message_types"] = sorted(row["message_types"].split(",")) if row["message_types"] else []
            row["position"] = json.loads(row["position"]) if row["position"] else None
        return _page(rows, limit)

    def map_points(self, filters, limit=500, mode="latest", bounds=None, extent_only=False, mobile_since=None,
                   cam_trails=False):
        """Return recent direct and unambiguous historically derived observations."""
        if mode not in ("latest", "observations"):
            raise ValueError("Choose a known map mode.")
        limit = _limit(limit)
        where, args = _where(filters)
        latest = mode == "latest"
        conditions = ["rank = 1"] if latest else []
        for key in ("intersection_id", "region"):
            if filters.get(key) is not None:
                conditions.append(f"{key} = ?")
                args.append(filters[key])
        if latest and mobile_since is not None:
            conditions.append(
                "(received_us >= ? OR (message_type = 'CAM' AND station_type BETWEEN 1 AND 11) IS NOT TRUE)"
            )
            args.append(mobile_since)
        condition = " AND ".join(conditions) or "1"
        common = f"""
            WITH filtered AS (
                SELECT p.id, p.received_us, p.receiver, p.station_id, p.message_type, p.station_type, p.security
                FROM packets p WHERE {where}
            ), {_MAP_IVIM_LATEST + ',' if latest else ''}
            {_MAP_OBSERVATIONS.format(ivi_filter=_MAP_IVIM_FILTER if latest else '')}
            {_MAP_LATEST if latest else ''}
            , eligible AS (SELECT * FROM {'ranked' if latest else 'identified'} WHERE {condition})
        """
        if extent_only:
            extent = dict(self._db.execute(common + _MAP_EXTENT, args).fetchone())
            total = extent.pop("total")
            return {"items": [], "extent": extent if total else None, "total": total,
                    "has_locations": total > 0, "truncated": False}

        viewport = "1"
        if bounds is not None:
            if isinstance(bounds, dict):
                bounds = [bounds[key] for key in ("west", "south", "east", "north")]
            west, south, east, north = bounds
            if not all(map(math.isfinite, bounds)) or south > north:
                raise ValueError("Choose valid map bounds.")
            # A viewport that crosses the antimeridian includes both sides.
            longitude = "longitude BETWEEN ? AND ?" if west <= east else "(longitude >= ? OR longitude <= ?)"
            viewport = f"latitude BETWEEN ? AND ? AND {longitude}"
            args.extend((south, north, west, east))
        marker_key = "marker_key" if latest else "json_array(packet_id, ordinal)"
        signals = _signal_intersections("page.packet_id", "page.message_type", """
            AND r.intersection_id IS page.intersection_id AND r.region IS page.region
            AND (page.derived = 0 OR r.ordinal = page.ordinal)
        """)
        rows = self._rows(common + f"""
            , visible AS (SELECT * FROM eligible WHERE {viewport}), page AS (
                SELECT * FROM visible ORDER BY received_us DESC, packet_id DESC, ordinal LIMIT ?
            ), counts AS (
                SELECT (SELECT count(*) FROM visible) AS total, EXISTS (SELECT 1 FROM eligible) AS has_locations,
                    (EXISTS (SELECT 1 FROM observations) OR EXISTS (
                        SELECT 1 FROM filtered f JOIN locations l ON l.packet_id = f.id
                        WHERE f.message_type = 'IVIM' AND l.role = 'ivi_reference'
                    )) AS has_positions
            )
            SELECT total, has_locations, has_positions, packet_id, received_us, receiver, station_id, station_type, message_type,
                security, role, latitude, longitude, region, intersection_id, revision, derived, source_packet_id, source_index, ordinal,
                denm_origin, denm_sequence, CASE WHEN packet_id IS NOT NULL THEN {marker_key} END AS marker_key,
                {signals}
            FROM counts LEFT JOIN page ON 1
            ORDER BY received_us DESC, packet_id DESC, ordinal
            """, (*args, limit))
        total, has_locations = rows[0]["total"], bool(rows[0]["has_locations"])
        has_positions = bool(rows[0]["has_positions"])
        if rows[0]["packet_id"] is None:
            rows = []
        for row in rows:
            del row["total"], row["has_locations"], row["has_positions"]
            row["derived"] = bool(row["derived"])
        self._summaries(rows, "packet_id")
        for row in rows:
            row["heading"] = row.get("cam", {}).get("heading_deg")
            ordinal = row.pop("ordinal")
            if row["role"] == "ivi_reference" or (row["message_type"] == "SPATEM" and row["derived"]):
                row["index"] = ordinal
        result = {"items": _unpack_signals(rows), "truncated": total > limit, "total": total,
                  "has_locations": has_locations, "has_positions": has_positions}
        if cam_trails and bounds is not None:
            result["trails"], result["trails_truncated"] = self._cam_trails(filters, rows)
        return result

    def cam_trail(self, packet_id, start_us, end_us, limit=500, cursor=None, snapshot_id=None):
        """Page a single mobile sender's history with one overlapping sample per page."""
        if start_us >= end_us:
            raise ValueError("The start time must precede the end time.")
        if (cursor is None) != (snapshot_id is None):
            raise ValueError("A trail continuation requires both a cursor and a snapshot.")
        anchor = self._db.execute("""
            SELECT receiver, station_id, station_type, message_type FROM packets WHERE id = ?
            """, (packet_id,)).fetchone()
        if anchor is None:
            raise FileNotFoundError
        receiver, station_id, station_type, message_type = anchor
        if message_type != "CAM" or station_id is None or station_type not in MOBILE_STATION_TYPES:
            raise ValueError("Choose a mobile CAM report to view its trail.")
        if snapshot_id is None:
            snapshot_id = self._db.execute("SELECT max(id) FROM packets").fetchone()[0]
        limit = max(2, _limit(limit))
        boundary = cursor or (start_us, 0)
        samples = self._rows("""
            SELECT p.id, p.received_us, p.station_type, l.latitude, l.longitude
            FROM packets p INDEXED BY packets_station_time
            LEFT JOIN locations l ON l.packet_id = p.id AND l.role = 'station'
            WHERE p.receiver = ? AND p.station_id = ? AND p.message_type = 'CAM'
                AND p.received_us >= ? AND p.received_us < ? AND p.id <= ?
                AND (p.received_us, p.id) >= (?, ?)
            ORDER BY p.received_us, p.id LIMIT ?
            """, (receiver, station_id, start_us, end_us, snapshot_id, *boundary, limit + 1))
        next_cursor = None
        if len(samples) > limit:
            last = samples[limit - 1]
            next_cursor = (last["received_us"], last["id"])
        return {
            "receiver": receiver, "station_id": station_id, "snapshot_id": snapshot_id,
            "segments": _trail_segments(samples[:limit], None), "cursor": next_cursor,
        }

    def _cam_trails(self, filters, points):
        anchors = {}
        for point in points:
            if (point["message_type"] == "CAM" and point["role"] == "station"
                    and point["station_id"] is not None and point["station_type"] in MOBILE_STATION_TYPES):
                anchors.setdefault((point["receiver"], point["station_id"]), point)
        truncated = len(anchors) > _TRAIL_SENDERS
        trails = []
        for (receiver, station_id), anchor in list(anchors.items())[:_TRAIL_SENDERS]:
            since = max(filters.get("start_us") or 0, anchor["received_us"] - _TRAIL_WINDOW_US)
            where, args = _where({
                **filters, "message_type": "CAM", "receiver": receiver, "station_id": station_id, "start_us": since,
            })
            samples = self._rows(f"""
                SELECT p.received_us, p.station_type, l.latitude, l.longitude
                FROM packets p INDEXED BY packets_station_time
                LEFT JOIN locations l ON l.packet_id = p.id AND l.role = 'station'
                WHERE {where} AND (p.received_us, p.id) <= (?, ?)
                ORDER BY p.received_us DESC, p.id DESC LIMIT ?
                """, (*args, anchor["received_us"], anchor["packet_id"], _TRAIL_SAMPLES + 1))
            truncated |= len(samples) > _TRAIL_SAMPLES
            segments = _trail_segments(reversed(samples[:_TRAIL_SAMPLES]), anchor["station_type"])
            if segments:
                trails.append({"receiver": receiver, "station_id": station_id, "segments": segments})
        return trails, truncated

    def _summaries(self, rows, id_key):
        ids = {row[id_key] for row in rows if row["message_type"] in ("CAM", "DENM", "MAPEM", "IVIM")}
        if not ids:
            return
        references = defaultdict(list)
        for packet_id, fields in self._db.execute(f"""
            SELECT packet_id, fields FROM packet_references
            WHERE packet_id IN ({', '.join('?' for _ in ids)})
            AND (kind IN ('cam_heading', 'cam_motion', 'denm_action', 'ivim')
                 OR (kind = 'intersection' AND fields -> '$.lane_count' IS NOT NULL))
            ORDER BY packet_id, ordinal
            """, tuple(ids)):
            references[packet_id].append(json.loads(fields))
        for row in rows:
            summaries = message_summary(row, references.get(row[id_key], ()))
            if id_key == "packet_id" and "mapem" in summaries:
                summaries["mapem"] = [ref for ref in summaries["mapem"] if ref["index"] == row["ordinal"]]
            row.update(summaries)

    def _rows(self, statement, params=()):
        return [dict(row) for row in self._db.execute(statement, params)]

    def count_range(self, start_us, end_us):
        return self._db.execute("SELECT count(*) FROM packets WHERE received_us >= ? AND received_us < ?", (
            start_us, end_us,
        )).fetchone()[0]

    def range_snapshot(self, start_us, end_us):
        return tuple(self._db.execute(
            "SELECT count(*), coalesce(max(id), 0) FROM packets WHERE received_us >= ? AND received_us < ?",
            (start_us, end_us),
        ).fetchone())

    def delete_range(self, start_us, end_us, limit=500, max_id=None):
        where = "received_us >= ? AND received_us < ?"
        if max_id is None:
            return self._delete(where, (start_us, end_us), limit)
        return self._delete(f"{where} AND id <= ?", (start_us, end_us, max_id), limit)

    def expire(self, before_us, limit=500):
        return self._delete("received_us < ?", (before_us,), limit)

    def _delete(self, where, args, limit):
        with self._db:
            deleted = self._db.execute(f"""
                DELETE FROM packets WHERE id IN (
                    SELECT id FROM packets WHERE {where} ORDER BY received_us, id LIMIT ?
                )
                """, (*args, _limit(limit)),
            ).rowcount
            if deleted:
                self._db.execute("DELETE FROM denm_cutoffs WHERE until_us <= unixepoch('now') * 1000000")
                self._db.execute("""
                    DELETE FROM denm_cutoffs WHERE action IN (
                        SELECT action FROM denm_cutoffs ORDER BY until_us DESC, action DESC LIMIT -1 OFFSET 4096
                    )
                """)
            return deleted

    def stats(self):
        states = dict(self._db.execute("SELECT key, value FROM archive_state WHERE key != 'write_probe' AND value > 0"))
        size = 0
        for file in (self.path, self.path.with_name(f"{self.path.name}-wal")):
            try:
                size += file.stat().st_size
            except FileNotFoundError:
                continue
        return {"packet_count": sum(states.values()), "size_bytes": size, "decode_states": states, "receivers": self.receivers()}

    def backup(self, destination):
        if Path(destination).resolve() == self.path.resolve():
            raise ValueError("Choose a separate archive backup destination.")
        target = sqlite3.connect(destination)
        try:
            self._db.backup(target)
        finally:
            target.close()
