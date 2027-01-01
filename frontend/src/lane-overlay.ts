import { divIcon, layerGroup, LayerGroup, Map as LeafletMap, marker, Polyline, polyline } from 'leaflet';
import { IntersectionLayout, LaneConnection, LanePoint } from './contracts';
import { closestLongitude } from './map-markers';

export type MovementStyle = (link: LaneConnection) => { category?: string; permissive?: boolean; selected?: boolean };

export function unwrapPath(path: LanePoint[], longitude: number): LanePoint[] {
  return path.map(([lat, lon]) => [lat, longitude = closestLongitude(lon, longitude)]);
}

export class LaneOverlay {
  private readonly paths: LayerGroup;
  private readonly movements: LayerGroup;
  private readonly centerlines: { id: number; line: Polyline }[] = [];
  private position?: number;
  private geometry?: IntersectionLayout;

  constructor(private readonly map: LeafletMap, private readonly minZoom: number) {
    this.paths = layerGroup().addTo(map);
    this.movements = layerGroup().addTo(map);
  }

  update(layout?: IntersectionLayout, style?: MovementStyle, selectedLane?: number): void {
    const center = this.map.getCenter().lng;
    const longitude = closestLongitude(layout?.reference_point?.[1] ?? layout?.lanes.find(lane => lane.path.length)?.path[0][1] ?? 0, center);
    const visible = this.map.getZoom() >= this.minZoom ? layout : undefined;
    if (this.geometry !== visible || this.position !== longitude) {
      this.geometry = visible;
      this.position = longitude;
      this.paths.clearLayers();
      this.centerlines.length = 0;
      for (const lane of visible?.lanes ?? []) {
        if (!lane.path.length) continue;
        const path = unwrapPath(lane.path, longitude);
        polyline(path, { interactive: false, className: 'lane-outline', weight: 6, smoothFactor: 0 }).addTo(this.paths);
        const line = polyline(path, { interactive: false, className: `lane-path lane-type-${lane.type.replace(/[^a-z]/gi, '')}`,
          weight: 3, smoothFactor: 0 }).addTo(this.paths);
        this.centerlines.push({ id: lane.lane_id, line });
        marker(path.at(-1)!, { interactive: false, keyboard: false, icon: divIcon({
          className: 'lane-id', html: String(lane.lane_id), iconSize: [24, 18], iconAnchor: [12, 9],
        }) }).addTo(this.paths);
      }
    }
    this.movements.clearLayers();
    if (!visible || !style) return;
    const highlighted = new Set<number>(selectedLane == null ? [] : [selectedLane]);
    for (const lane of visible.lanes) {
      for (const link of lane.connections) {
        if (!style(link).selected) continue;
        highlighted.add(link.from_lane);
        if (link.target_status === 'local') highlighted.add(link.to_lane);
      }
    }
    for (const { id, line } of this.centerlines) line.getElement()?.classList.toggle('lane-selected', highlighted.has(id));
    const lanes = new Map(visible.lanes.map(lane => [lane.lane_id, lane]));
    const counts = new Map<number, number>();
    for (const lane of visible.lanes) counts.set(lane.lane_id, (counts.get(lane.lane_id) ?? 0) + 1);
    for (const lane of visible.lanes) {
      if (!lane.path.length || counts.get(lane.lane_id) !== 1) continue;
      for (const link of lane.connections) {
        const target = lanes.get(link.to_lane);
        if (link.target_status !== 'local' || !target?.path.length) continue;
        // The DSRC node order runs from the conflict area outwards. Only the
        // endpoints are measured. The quadratic connector illustrates the link.
        const [lat1, lon1] = unwrapPath(lane.path, longitude)[0];
        const [lat2, lon2] = unwrapPath(target.path, lon1)[0];
        if (lat1 === lat2 && lon1 === lon2) continue;
        const midLat = (lat1 + lat2) / 2 + (lon2 - lon1) * .16;
        const midLon = (lon1 + lon2) / 2 - (lat2 - lat1) * .16;
        const curve: LanePoint[] = Array.from({ length: 11 }, (_, i) => {
          const t = i / 10;
          const u = 1 - t;
          return [u * u * lat1 + 2 * t * u * midLat + t * t * lat2, u * u * lon1 + 2 * t * u * midLon + t * t * lon2];
        });
        const { category, selected, permissive } = style(link);
        const appearance = `movement-${category ?? 'neutral'}${selected ? ' movement-selected' : ''}${permissive ? ' movement-permissive' : ''}`;
        polyline(curve, { interactive: false, className: `lane-connector ${appearance}`, weight: selected ? 5 : 3 }).addTo(this.movements);
        const previous = this.map.latLngToLayerPoint(curve[5]);
        const next = this.map.latLngToLayerPoint(curve[6]);
        const arrow = document.createElement('span');
        arrow.textContent = '➤';
        arrow.style.transform = `rotate(${Math.atan2(next.y - previous.y, next.x - previous.x)}rad)`;
        marker(curve[6], { interactive: false, keyboard: false, icon: divIcon({
          html: arrow, className: `lane-arrow ${appearance}`, iconSize: [12, 12], iconAnchor: [6, 6],
        }) }).addTo(this.movements);
      }
    }
  }
}
