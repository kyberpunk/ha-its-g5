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
  mapem?: IntersectionSummary[];
  ivim?: IvimSummary;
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

export interface IvimScope {
  applicableLanes?: number[];
  direction?: number;
  relevanceZoneIds?: number[];
  detectionZoneIds?: number[];
  driverAwarenessZoneIds?: number[];
}

export interface IvimItem extends IvimScope {
  category: 'speed' | 'end_speed' | 'lane' | 'text' | 'sign';
  minimum?: number;
  maximum?: number;
  unit?: string;
  laneStatus?: number;
  text?: string;
  conditions?: boolean;
}

export interface IvimSummary {
  country: string;
  provider: number;
  ivi_id: number;
  status: 'new' | 'update' | 'cancellation' | 'negation' | 'unknown';
  status_code: number;
  timestamp_us?: number;
  valid_from_us?: number;
  valid_to_us?: number;
  item?: IvimItem;
  additional_count?: number;
  conflicting_speeds?: boolean;
  speeds_vary_by_lane?: boolean;
}

interface IvimSign extends IvimItem {
  catalogue: string;
  code: unknown;
  speed_attributes?: { minimum?: number; maximum?: number; unit?: string; unit_code: number }[];
}

interface IvimPart extends IvimScope {
  iviType?: number;
  iviPurpose?: number;
  laneStatus?: number;
  conditions?: boolean;
  signs: IvimSign[];
  text: { language: string; textContent: string }[];
  tree_path: string;
}

export interface IvimDetail extends IvimSummary {
  containers: { type: string; tree_path: string; parts?: IvimPart[] }[];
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
  intersection_layouts?: IntersectionLayout[];
  ivim_detail?: IvimDetail;
  locations?: Location[];
  capture_time?: number;
  capture_time_source?: string;
  timestamp_source?: string;
  notification_preview?: string;
  link_type?: number | null;
  frame_length?: number | null;
  signal_intersections?: SignalIntersection[];
  signal_details?: Record<string, SignalTimingDetail[]>;
}

export interface SignalIntersection {
  index?: number;
  intersection_id: number;
  region: number | null;
  revision?: number;
  clock?: SignalClock;
  groups: SignalGroup[];
}

export interface SignalClock {
  moy?: number;
  ms_in_minute?: number;
  status?: [number, number];
}

export interface SignalTiming {
  earliest_ms?: number;
  likely_ms?: number;
  latest_ms?: number;
  reason?: string;
  likely_reason?: string;
  latest_reason?: string;
}

export interface SignalGroup {
  group: number;
  phase: string;
  timing?: SignalTiming;
  next_phase?: string;
  next_green?: SignalTiming & { phase: string };
}

export interface SignalTimingDetail {
  group: number;
  events: { phase: string; marks?: Record<string, number> }[];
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
  source_index?: number | null;
  index?: number;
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

export interface CamTrailPage extends CamTrail {
  cursor: Cursor | null;
  snapshot_id: Id;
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

export type LanePoint = [number, number];

export interface IntersectionSummary {
  index: number;
  region: number | null;
  intersection_id: number;
  revision: number;
  name?: string | null;
  lane_count: number;
  connection_count: number;
  resolved_connection_count: number;
  signal_group_count: number;
  lane_types: Record<string, number>;
  layout_key: string;
}

export interface LaneConnection {
  from_lane: number;
  to_lane: number;
  maneuvers: string[];
  signal_group: number | null;
  connection_id: number | null;
  restriction_class: number | null;
  remote_intersection: { intersection_id: number; region: number | null } | null;
  target_status: 'local' | 'remote' | 'ambiguous' | 'unresolved';
}

export interface Lane {
  lane_id: number;
  name?: string | null;
  type: string;
  directions: string[];
  ingress_approach: number | null;
  egress_approach: number | null;
  maneuvers: string[];
  path: LanePoint[];
  path_status: 'available' | 'unavailable';
  path_reason: string | null;
  connections: LaneConnection[];
}

export interface IntersectionLayout extends IntersectionSummary {
  reference_point: LanePoint | null;
  message_revision: number;
  lane_width_cm: number | null;
  speed_limits: { type: string; speed_cms: number }[];
  lanes: Lane[];
}

export interface LayoutReport {
  packet_id: Id;
  received_us: number;
  receiver: string;
  station_id: number | null;
  layout: IntersectionLayout;
}

export interface LayoutSource {
  packet_id: Id;
  index: number;
  layout_key: string;
  station_id: number | null;
}

export interface SignalReport {
  packet_id: Id;
  received_us: number;
  revision: number;
  station_id: number;
  entry?: number;
  clock?: SignalClock;
  groups: SignalGroup[];
  source?: LayoutSource;
  reason?: string;
}

export interface SignalWindow extends Page<SignalReport> {
  sender: number | null;
  senders: number[];
  server_time_us: number;
  region: number | null;
  intersection_id: number;
}
