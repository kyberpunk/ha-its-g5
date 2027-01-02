import { divIcon, DomEvent, latLng, Map as LeafletMap, marker, Marker } from 'leaflet';
import { Observation } from './contracts';
import { button } from './dom';
import { messageLabel } from './message-summary';
import { trafficColor } from './packet-badge';
import { t } from './strings';

const CELL_SIZE = 54;
const SIZE = 36;
const TRAFFIC_PAIR_DISTANCE_M = 20;
const TRAFFIC_PAIR_DISTANCE_PX = 28;
const SYMBOLS = {
  station: 'M12 6a6 6 0 1 0 0 12 6 6 0 1 0 0-12Z',
  heading: 'M12 3 6 19l6-3 6 3-6-16Z',
  pedestrian: 'M12 5a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm-4 8 2-4 3-2 2 4 3 2m-5-6-2 7 4 3 1 4m-5-7-2 4-3 3',
  bicycle: 'M8 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm14 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM5 16l4-7 4 7H5m8 0 3-9h3M7 9h4',
  motorcycle: 'M7 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm15 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM5 16l3-5h6l2-4h3m-3 0 3 9M8 16h5l3-4',
  car: 'M5 10 7 5h10l2 5m-14 0h14l2 2v6H3v-6Zm1 8v2m12-2v2M6.5 14h1m9 0h1',
  bus: 'M5 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v13H5Zm0 7h14M7 18v3m10-3v3M8 15h.5m7 0h.5M9 6h6',
  'light-truck': 'M3 9h9l3 3h4l2 2v4h-3M3 9v9h3m4 0h4m-4 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  'heavy-truck': 'M2 5h12v10H2Zm12 3h4l4 4v5h-3m-5-2v2h1M2 15v2h3m4 0h5m-5 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm10 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  trailer: 'M3 6h13v11h-4m-4 0H3Zm13 8h5m-9 3a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  'special-vehicle': 'M3 9h10l3 3h3l2 3v3h-3m-4 0h-4m-4 0H3Zm7 9a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM8 9V6h5v3M10.5 4v.1',
  tram: 'M8 5h8l2 2v9H6V7Zm-2 7h12M9 8h6M9 16l-3 5m9-5 3 5M8 19h8m-6-14 4-3',
  roadside: 'M12 14v7m-3 0h6M9 10a3 3 0 0 1 6 0 3 3 0 1 1-6 0Zm-3 5a8 8 0 0 1 0-10m12 0a8 8 0 0 1 0 10',
  mapem: 'M8 21V13C8 10 5 7 3 6M12 21V3M16 21V13C16 10 19 7 21 6',
  spatem: 'M8 3h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM12 7h.01M12 12h.01M12 17h.01',
  event: 'M12 4 3 20h18L12 4Zm0 6v4m0 2.5v.5',
  ivim: 'M12 15v7m-3 0h6M12 2l7 7-7 7-7-7 7-7Zm0 5v2m0 2h.01',
};

type Kind = keyof typeof SYMBOLS;

const CAM_GLYPHS: Readonly<Partial<Record<number, Kind>>> = {
  1: 'pedestrian',
  2: 'bicycle',
  3: 'motorcycle',
  4: 'motorcycle',
  5: 'car',
  6: 'bus',
  7: 'light-truck',
  8: 'heavy-truck',
  9: 'trailer',
  10: 'special-vehicle',
  11: 'tram',
};

type MarkerSet = {
  keys: Set<string>;
  points: Observation[];
  layer: Marker;
  control: HTMLButtonElement;
  style?: string;
};

type Group = { points: Observation[]; x: number; y: number };

function markerKind(point: Observation): Kind {
  if (point.message_type === 'SPATEM') return 'spatem';
  if (point.message_type === 'MAPEM') return 'mapem';
  if (point.role === 'ivi_reference') return 'ivim';
  if (point.role === 'event') return 'event';
  if (point.role === 'intersection') return 'mapem';
  if (Number(point.station_type) === 15) return 'roadside';
  const cam = camGlyph(point);
  return cam ?? (hasHeading(point.heading) ? 'heading' : 'station');
}

function camGlyph(point: Observation): Kind | undefined {
  return point.message_type === 'CAM' ? CAM_GLYPHS[Number(point.station_type)] : undefined;
}

function hasHeading(heading?: number | null): heading is number {
  return heading != null && Number.isFinite(heading);
}


function observationKey(point: Observation): string {
  return point.marker_key ?? JSON.stringify([point.packet_id, point.receiver, point.role, point.region, point.intersection_id,
    point.latitude, point.longitude]);
}

export function closestLongitude(longitude: number, around: number): number {
  return longitude + 360 * Math.round((around - longitude) / 360);
}

export function markerIcon(kind: Kind, heading?: number | null): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.dataset.glyph = kind;
  if (kind === 'heading') svg.style.transform = `rotate(${heading}deg)`;
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', SYMBOLS[kind]);
  svg.append(path);
  return svg;
}

function coLocated(points: Observation[]): boolean {
  const first = points[0];
  return points.every(point => point.latitude === first.latitude && (point.longitude - first.longitude) % 360 === 0);
}

function isMobileCam(point: Observation): boolean {
  return point.message_type === 'CAM' && Number(point.station_type) !== 15;
}

function isDenm(point: Observation): boolean {
  return point.message_type === 'DENM' && point.role === 'event';
}

function trafficPair(points: Observation[]): { vehicle: Observation; event: Observation } | undefined {
  const vehicle = points.find(isMobileCam);
  const event = points.find(isDenm);
  if (!vehicle || !event) return undefined;
  const anchor = latLng(event.latitude, event.longitude);
  if (coLocated(points) || points.every(point =>
    (isMobileCam(point) || isDenm(point)) && anchor.distanceTo([point.latitude, point.longitude]) <= TRAFFIC_PAIR_DISTANCE_M)) {
    return { vehicle, event };
  }
  return undefined;
}

function intersectionPairLabel(points: Observation[]): string | undefined {
  if (!points.some(point => point.message_type === 'MAPEM') || !points.some(point => point.message_type === 'SPATEM') ||
      !coLocated(points)) return undefined;
  const first = points[0];
  const shared = first.intersection_id != null && points.every(point =>
    first.region === point.region && first.intersection_id === point.intersection_id);
  return `${shared ? `Intersection ${first.intersection_id}` : 'Overlapping reports'} · MAPEM layout and SPATEM signals`;
}

export function pairedLabel(points: Observation[]): string | undefined {
  return intersectionPairLabel(points) ?? (trafficPair(points) ? t('pairedTraffic') : undefined);
}

export function reportGlyph(point: Observation): HTMLElement {
  const wrapper = document.createElement('span');
  wrapper.className = 'report-glyph';
  wrapper.dataset.trafficColor = trafficColor(point);
  wrapper.append(markerIcon(markerKind(point), point.heading));
  return wrapper;
}

function groups(map: LeafletMap, points: Observation[], clustered: boolean): Map<string, Group> {
  const zoom = map.getZoom();
  const center = map.getCenter().lng;
  const bins = new Map<string, Group>();
  for (const point of points) {
    const longitude = closestLongitude(point.longitude, center);
    const { x, y } = map.project([point.latitude, longitude], zoom);
    const key = clustered ? `${Math.floor(x / CELL_SIZE)},${Math.floor(y / CELL_SIZE)}` : `${point.latitude},${longitude}`;
    const group = bins.get(key);
    if (group) {
      group.points.push(point);
      group.x += x;
      group.y += y;
    } else bins.set(key, { points: [point], x, y });
  }
  // The vehicle and the event may differ by a few metres. Pair the nearest
  // overlapping vehicle with each event while leaving other vehicles separate.
  const vehicles = [...bins].filter(([, group]) => group.points.every(isMobileCam));
  for (const event of bins.values()) {
    if (!event.points.every(isDenm)) continue;
    let nearest: string | undefined;
    let limit = TRAFFIC_PAIR_DISTANCE_PX;
    for (const [key, vehicle] of vehicles) {
      if (!bins.has(key)) continue;
      const distance = Math.hypot(event.x / event.points.length - vehicle.x / vehicle.points.length,
        event.y / event.points.length - vehicle.y / vehicle.points.length);
      if (distance > limit || !trafficPair([...event.points, ...vehicle.points])) continue;
      nearest = key;
      limit = distance;
    }
    if (nearest != null) {
      event.points.push(...bins.get(nearest)!.points);
      bins.delete(nearest);
    }
  }
  return bins;
}

export class TrafficMarkers {
  private readonly markers = new Map<string, MarkerSet>();

  constructor(private readonly map: LeafletMap, private readonly refine: (points: Observation[]) => void,
    private readonly choose: (points: Observation[]) => void) {}

  update(points: Observation[], clustered: boolean, truncated: boolean, live: boolean): void {
    const focused = (this.map.getContainer().getRootNode() as ShadowRoot | Document).activeElement;
    let transferFocus: Set<string> | undefined;
    const retained = new Set<string>();
    const selection = groups(this.map, points, clustered);
    const center = this.map.getCenter().lng;
    for (const [key, { points, x, y }] of selection) {
      const keys = new Set(points.map(observationKey));
      const anchor = trafficPair(points)?.event ?? (coLocated(points) ? points[0] : undefined);
      const location = anchor ? latLng(anchor.latitude, closestLongitude(anchor.longitude, center))
        : this.map.unproject([x / points.length, y / points.length]);
      const entry = this.markers.get(key) ?? this.add(key, keys, location);
      entry.points = points;
      entry.keys = keys;
      if (!entry.layer.getLatLng().equals(location)) entry.layer.setLatLng(location);
      this.describe(entry, clustered, truncated, live);
      retained.add(key);
    }
    for (const [key, entry] of this.markers) {
      if (retained.has(key)) continue;
      if (entry.control === focused) transferFocus = entry.keys;
      entry.layer.remove();
      this.markers.delete(key);
    }
    if (transferFocus) {
      const target = [...this.markers.values()].find(entry => [...entry.keys].some(key => transferFocus.has(key)));
      (target?.control ?? this.map.getContainer()).focus({ preventScroll: true });
    }
  }

  private add(key: string, keys: Set<string>, position: ReturnType<typeof latLng>): MarkerSet {
    const control = button('', () => {
      const entry = this.markers.get(key);
      if (!entry) return;
      if (entry.points.length > 1 && this.map.getZoom() < this.map.getMaxZoom() &&
        !coLocated(entry.points) && !trafficPair(entry.points)) {
        this.refine(entry.points);
      } else this.choose(entry.points);
    }, 'g5-marker');
    DomEvent.disableClickPropagation(control);
    const layer = marker(position, {
      icon: divIcon({ html: control, className: 'g5-marker-anchor', iconSize: [SIZE, SIZE], iconAnchor: [SIZE / 2, SIZE / 2] }),
      keyboard: false, interactive: false,
    }).addTo(this.map);
    const entry = { keys, points: [], layer, control };
    this.markers.set(key, entry);
    return entry;
  }

  private describe(entry: MarkerSet, clustered: boolean, truncated: boolean, live: boolean): void {
    const first = entry.points[0];
    const kind = markerKind(first);
    const count = entry.points.length;
    const cam = camGlyph(first);
    const mobile = cam != null || kind === 'station' || kind === 'heading';
    const name = kind === 'ivim' ? t('iviReference') : mobile ? t('stationPosition') : kind === 'roadside' ? t('roadsidePosition') : kind === 'event' ? t('event') : kind === 'spatem' ? 'Signal phases' : 'Intersection layout';
    const countLabel = clustered ? truncated ? 'loadedObservations' : 'cluster' : truncated ? 'loadedPositions' : 'positionCount';
    const junction = intersectionPairLabel(entry.points);
    const traffic = junction ? undefined : trafficPair(entry.points);
    const paired = junction ?? (traffic ? t('pairedTraffic') : undefined);
    const label = count > 1
      ? [paired, t(countLabel, { count })].filter(Boolean).join(' · ')
      : [name, kind === 'ivim' ? null : first.message_type ?? t('unknown'), messageLabel(first), first.receiver,
        first.derived ? t('derived') : null].filter(Boolean).join(' · ');
    const color = count === 1 ? trafficColor(first) : '';
    const vehicleKind = traffic ? markerKind(traffic.vehicle) : undefined;
    const style = count > 1 ? `${paired ?? 'cluster'}/${count}/${truncated}/${vehicleKind}/${traffic?.vehicle.heading}`
      : `${kind}/${color}/${first.heading}/${first.derived}`;
    entry.control.title = label;
    entry.control.setAttribute('aria-label', label);
    entry.control.classList.toggle('is-aging', live && count === 1 && mobile &&
      Date.now() - first.received_us / 1000 > 30_000);
    if (style === entry.style) return;
    entry.style = style;
    entry.control.dataset.trafficColor = color;
    entry.control.dataset.kind = paired ? 'paired' : count > 1 ? 'cluster' : kind;
    entry.control.classList.toggle('is-derived', count === 1 && first.derived === true);
    const size = paired ? [64, 44] : [SIZE, SIZE];
    const anchor = entry.layer.getElement();
    if (anchor) {
      anchor.style.width = `${size[0]}px`;
      anchor.style.height = `${size[1]}px`;
      anchor.style.marginLeft = `${-size[0] / 2}px`;
      anchor.style.marginTop = `${-size[1] / 2}px`;
    }
    const badge = document.createElement('span');
    badge.className = 'marker-count';
    badge.textContent = `${count}${truncated ? '+' : ''}`;
    const pairIcons = junction ? [markerIcon('mapem'), markerIcon('spatem')] : [];
    if (traffic && vehicleKind) {
      const vehicle = markerIcon(vehicleKind, traffic.vehicle.heading);
      vehicle.dataset.trafficColor = 'cam';
      const warning = markerIcon('event');
      warning.dataset.trafficColor = 'denm';
      pairIcons.push(vehicle, warning);
    }
    const children: (Node | string)[] = paired
      ? [...pairIcons, ...(count > 2 || truncated ? [badge] : [])]
      : [count > 1 ? badge.textContent : markerIcon(kind, first.heading)];
    if (count === 1 && cam && hasHeading(first.heading)) {
      const heading = document.createElement('span');
      heading.className = 'cam-marker-bearing';
      heading.setAttribute('aria-hidden', 'true');
      heading.style.transform = `rotate(${first.heading}deg)`;
      children.push(heading);
    }
    entry.control.replaceChildren(...children);

  }

  clear(): void {
    for (const entry of this.markers.values()) entry.layer.remove();
    this.markers.clear();
  }
}
