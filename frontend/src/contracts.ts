export type Id = string | number;
export type Tab = 'map' | 'messages' | 'stations' | 'settings';
export type Cursor = [number, Id];
export type Bounds = [number, number, number, number];
export type Filters = {
  receiver?: string;
  message_type?: string;
  station_id?: number;
  intersection_id?: number;
  region?: number;
  denm_origin?: number;
  denm_sequence?: number;
  security?: string;
  state?: string;
  search?: string;
  start_us?: number;
  end_us?: number;
};

export interface MessageMetadata {
  message_type?: string | null;
  station_type?: number | string | null;
  cam?: {
    speed_cms?: number | null;
    heading_deg?: number | null;
    drive_direction?: string | null;
  };
  denm?: {
    cause_code?: number | null;
    subcause_code?: number | null;
    origin?: number | null;
    sequence?: number | null;
    termination?: string | null;
    detected_us?: number | null;
    updated_us?: number | null;
    validity_s?: number | null;
    valid_until_us?: number | null;
  };
}

export interface Packet extends MessageMetadata {
  id: Id;
  received_us: number;
  receiver: string;
  topic?: string;
  state?: string;
  error?: string;
  version?: string;
  message_type?: string;
  protocol_version?: number;
  station_id?: number | null;
  security?: string;
  summary?: string;
  byte_length?: number;
  tree?: FieldNode[];
  locations?: Location[];
  capture_time?: number;
  capture_time_source?: string;
  timestamp_source?: string;
  notification_preview?: string;
  link_type?: number | null;
  frame_length?: number | null;
  signal_intersections?: SignalIntersection[];
}

export interface SignalIntersection {
  intersection_id: number;
  region: number | null;
  groups: { group: number; phase: string }[];
}

export interface FieldNode {
  path: string;
  name: string;
  value: unknown;
  interpretation?: unknown;
  unit?: string;
  description?: string;
  children?: FieldNode[];
}

export interface Location {
  latitude: number;
  longitude: number;
  role?: string;
  region?: number;
  intersection_id?: number;
  derived?: boolean;
  source_packet_id?: Id;
}

export interface Observation extends Location, MessageMetadata {
  packet_id: Id;
  receiver: string;
  station_id?: number | null;
  heading?: number | null;
  security?: string | null;
  denm_origin?: number | null;
  denm_sequence?: number | null;
  marker_key?: string;
  signal_intersections?: SignalIntersection[];
  received_us: number;
}

export interface CamTrail {
  receiver: string;
  station_id: number;
  segments: [number, number][][];
}

export interface MapPage extends Page<Observation> {
  total?: number;
  has_locations?: boolean;
  has_positions?: boolean;
  trails?: CamTrail[];
  trails_truncated?: boolean;
  extent?: { south: number; west: number; north: number; east: number } | null;
}

export interface Group extends Packet {
  count: number;
  first_received_us: number;
  last_received_us: number;
}

export interface Station extends Group {
  message_types?: string[];
  position?: Location & { packet_id: Id; received_us: number };
}

export interface Page<T> {
  items: T[];
  cursor?: Cursor | null;
  truncated?: boolean;
}

export interface Rule {
  enabled: boolean;
  destination: string;
  message_types: string[];
  receiver?: string;
  station_id?: number;
  cooldown_seconds: number;
}

export interface Settings {
  retention_days?: number | null;
  reserve_mb?: number;
  use_default_tiles?: boolean;
  tile_url?: string;
  tile_attribution?: string;
  native_map_enabled?: boolean;
  native_map_rsus?: boolean;
  native_map_intersections?: boolean;
  native_map_hazards?: boolean;
  native_map_mobile?: boolean;
  native_map_infrastructure_days?: number;
  native_map_mobile_minutes?: number;
  native_map_limit?: number;
  receiver_names?: Record<string, string>;
  receivers?: string[];
  notify_rules?: Rule[];
  notify_companion_actions?: string[];
}

export interface Receiver {
  id: string;
  name?: string;
  enabled?: boolean;
  status?: string;
  received_count?: number;
  last_received_us?: number;
}

export interface Status {
  settings?: Settings;
  native_map?: {
    counts: Record<'rsu' | 'intersection' | 'hazard' | 'mobile', number>;
    omitted: number;
    candidate_limit_reached?: boolean;
  } | null;
  warnings?: string[];
  receivers?: Receiver[];
  storage_bytes?: number;
  free_bytes?: number;
  counters?: Record<string, number>;
  recording?: boolean | string;
}

export interface Destination { id: string; name?: string }

export interface Hass {
  language?: string;
  user?: { id: string; is_admin: boolean };
  config?: { time_zone?: string; latitude?: number; longitude?: number };
  themes?: { darkMode: boolean };
  callWS<T>(request: Record<string, unknown>): Promise<T>;
  fetchWithAuth(path: string, init?: RequestInit): Promise<Response>;
  connection?: {
    subscribeMessage(callback: (event: { kind?: string }) => void, request: Record<string, unknown>): Promise<() => Promise<void> | void>;
  };
}
