import { divIcon, DomEvent, latLng, Map as LeafletMap, marker, Marker } from 'leaflet';
import { Observation } from './contracts';
import { button } from './dom';
import { messageLabel } from './message-summary';
import { t } from './strings';

const CELL_SIZE = 54;
const SIZE = 36;
const SYMBOLS = {
  station: 'M12 6a6 6 0 1 0 0 12 6 6 0 1 0 0-12Z',
  heading: 'M12 3 6 19l6-3 6 3-6-16Z',
  roadside: 'M12 14v7m-3 0h6M9 10a3 3 0 0 1 6 0 3 3 0 1 1-6 0Zm-3 5a8 8 0 0 1 0-10m12 0a8 8 0 0 1 0 10',
  infrastructure: 'M8 3h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm4 4v.5m0 4.25v.5m0 4.25v.5',
  event: 'M12 4 3 20h18L12 4Zm0 6v4m0 2.5v.5',
  derived: 'M12 3 3 12l9 9 9-9-9-9Z',
};

type Kind = keyof typeof SYMBOLS;

type MarkerSet = {
  keys: Set<string>;
  points: Observation[];
  layer: Marker;
  control: HTMLButtonElement;
  style?: string;
};

type Group = { points: Observation[]; x: number; y: number };

function markerKind(point: Observation): Kind {
  if (point.derived) return 'derived';
  if (point.role === 'event') return 'event';
  if (point.role === 'intersection') return 'infrastructure';
  if (Number(point.station_type) === 15) return 'roadside';
  return point.heading != null && Number.isFinite(point.heading) ? 'heading' : 'station';
}

function observationKey(point: Observation): string {
  return point.marker_key ?? JSON.stringify([point.packet_id, point.receiver, point.role, point.region, point.intersection_id,
    point.latitude, point.longitude]);
}

export function closestLongitude(longitude: number, around: number): number {
  return longitude + 360 * Math.round((around - longitude) / 360);
}

function icon(kind: Kind, heading?: number | null): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (kind === 'heading') svg.style.transform = `rotate(${heading}deg)`;
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', SYMBOLS[kind]);
  svg.append(path);
  return svg;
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
    for (const { points, x, y } of selection.values()) {
      const keys = new Set(points.map(observationKey));
      const key = JSON.stringify([...keys].sort());
      const location = points.length === 1
        ? latLng(points[0].latitude, closestLongitude(points[0].longitude, this.map.getCenter().lng))
        : this.map.unproject([x / points.length, y / points.length]);
      const entry = this.markers.get(key) ?? this.add(key, keys, location);
      entry.points = points;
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
        entry.points.some(point => point.latitude !== entry.points[0].latitude ||
          Math.abs(point.longitude - entry.points[0].longitude) % 360 > 0)) {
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
    const name = kind === 'station' || kind === 'heading' ? t('stationPosition') : kind === 'roadside' ? t('roadsidePosition') : t(kind);
    const countLabel = clustered ? truncated ? 'loadedObservations' : 'cluster' : truncated ? 'loadedPositions' : 'positionCount';
    const label = count > 1
      ? t(countLabel, { count })
      : [name, first.message_type ?? t('unknown'), messageLabel(first), first.receiver].filter(Boolean).join(' · ');
    const style = count > 1 ? `cluster/${count}/${truncated}` : `${kind}/${first.heading}`;
    entry.control.title = label;
    entry.control.setAttribute('aria-label', label);
    entry.control.classList.toggle('is-aging', live && count === 1 && (kind === 'heading' || kind === 'station') &&
      Date.now() - first.received_us / 1000 > 30_000);
    if (style === entry.style) return;
    entry.style = style;
    entry.control.dataset.kind = count > 1 ? 'cluster' : kind;
    entry.control.replaceChildren(count > 1 ? `${count}${truncated ? '+' : ''}` : icon(kind, first.heading));
  }

  clear(): void {
    for (const entry of this.markers.values()) entry.layer.remove();
    this.markers.clear();
  }
}
