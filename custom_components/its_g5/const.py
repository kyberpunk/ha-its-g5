"""Shared configuration for ITS-G5 Explorer."""
from __future__ import annotations

DOMAIN = "its_g5"
NAME = "ITS-G5 Explorer"
PANEL_PATH = "its-g5"
STATIC_URL = "/its_g5_assets"
EXPLORER_ACCESS_ADMIN = "administrators"
EXPLORER_ACCESS_ALL = "all_users"
DEFAULTS = {
    "packet_topic": "its/+/packet",
    "status_topic": "its/+/status",
    "receivers": [],
    "receiver_names": {},
    "retention_days": 30,
    "reserve_mb": 256,
    "explorer_access": EXPLORER_ACCESS_ADMIN,
    "use_default_tiles": True,
    "tile_url": "",
    "tile_attribution": "",
    "native_map_enabled": False,
    "native_map_rsus": True,
    "native_map_intersections": True,
    "native_map_hazards": True,
    "native_map_mobile": False,
    "native_map_infrastructure_days": 30,
    "native_map_mobile_minutes": 5,
    "native_map_limit": 100,
    "notify_rules": [],
    "notify_companion_actions": [],
}
MAX_TIMESTAMP_US = 253402300799999999
MAX_PACKET_ID = 2**63 - 1
PAGE_LIMIT = 500
BATCH_SIZE = 100
BATCH_SECONDS = 0.25
QUEUE_PACKETS = 4096
QUEUE_BYTES = 16 * 1024 * 1024
MAX_FRAME_BYTES = 1024 * 1024
