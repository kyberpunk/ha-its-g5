import { DomEvent, GridLayer, LatLngBoundsExpression, layerGroup, LayerGroup, map as leafletMap, Map as LeafletMap, Point, polyline } from 'leaflet';
import upstreamCss from 'leaflet/dist/leaflet.css';
import { Bounds, CamTrail, IntersectionLayout, Observation, Settings } from './contracts';
import { LaneOverlay, MovementStyle, unwrapPath } from './lane-overlay';
import { button, element } from './dom';
import { closestLongitude, TrafficMarkers } from './map-markers';
import { AuthenticatedTile, Basemap, createBasemap, tileTemplate } from './map-tiles';
import { t } from './strings';
import css from './map.css';

export { tileTemplate };

const MAX_LAT = 85.05112878;
const MAX_ZOOM = 19;
const WORLD_METRES = 40075017;
const FALLBACK_VIEW = { latitude: 50.0755, longitude: 14.4378, zoom: 12 };
const WORLD_WIDTH = 360;

type View = typeof FALLBACK_VIEW;
type Extent = Bounds | { west: number; south: number; east: number; north: number };
type Padding = Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>;

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

function wrapLongitude(value: number): number {
  return ((value + 180) % WORLD_WIDTH + WORLD_WIDTH) % WORLD_WIDTH - 180;
}

function validCoordinates(latitude: number, longitude: number): boolean {
  return Number.isFinite(latitude) && Math.abs(latitude) <= 90 && Number.isFinite(longitude) && Math.abs(longitude) <= 180;
}

function link(text: string, href: string): HTMLAnchorElement {
  const node = element('a', { text });
  node.href = href;
  node.target = '_blank';
  node.rel = 'noopener noreferrer';
  return node;
}

function control(label: string, symbol: string, action: () => void): HTMLButtonElement {
  const node = button(symbol, action);
  node.title = label;
  node.setAttribute('aria-label', label);
  return node;
}

function devicePosition(): Promise<GeolocationCoordinates | undefined> {
  if (!window.isSecureContext || !navigator.geolocation) return Promise.resolve(undefined);
  return new Promise<GeolocationCoordinates | undefined>(resolve => {
    navigator.geolocation.getCurrentPosition(position => resolve(position.coords), () => resolve(undefined),
      { maximumAge: 60_000, timeout: 5_000 });
  }).catch(() => undefined);
}

export class TrafficMap {
  readonly root = element('section', { className: 'traffic-map' });
  private readonly stage = element('div', { className: 'map-stage' });
  private readonly credit = element('div', { className: 'map-credit' });
  private readonly mapMessage = element('div', { className: 'map-message' });
  private readonly tileError = element('div', { className: 'map-tile-error' });
  private readonly locateButton = control(t('myLocation'), '⌖', () => { void this.locate(); });
  private readonly expandButton = control(t('expandMap'), '⛶', () => this.onFullscreen?.());
  private readonly zoomIn = control(t('zoomIn'), '+', () => this.shiftZoom(1));
  private readonly zoomOut = control(t('zoomOut'), '−', () => this.shiftZoom(-1));
  private readonly watcher = new ResizeObserver(() => this.mapView?.invalidateSize({ pan: true }));
  private mapView?: LeafletMap;
  private markers?: TrafficMarkers;
  private trailLayer?: LayerGroup;
  private trails: CamTrail[] = [];
  private fullTrail?: CamTrail;
  private fullTrailWorld?: number;
  private laneLayer?: LaneOverlay;
  private layout?: IntersectionLayout;
  private movementStyle?: MovementStyle;
  private selectedLane?: number;
  private rasterPane?: HTMLElement;
  private raster?: GridLayer;
  private basemap?: Basemap;
  private points: Observation[] = [];
  private clustered = false;
  private truncated = false;
  private live = false;
  private view = FALLBACK_VIEW;
  private homeView?: View;
  private padding: Padding = {};
  private viewRevision = 0;
  private hasInitialView = false;
  private storageKey?: string;
  private movingAutomatically = false;
  private persistOnMove = false;
  private wheelTimer?: number;
  private wheelDelta = 0;
  private wheelOrigin?: Point;
  private checkedLocationPermission = false;
  private locationNotice = '';
  private fitPending = false;

  constructor(private readonly viewportChanged: () => void, private readonly chosen: (points: Observation[]) => void,
    private readonly fetchTile: AuthenticatedTile, private readonly onFit?: () => void, private readonly onFullscreen?: () => void, private readonly layoutOnly = false) {
    this.stage.tabIndex = 0;
    this.stage.setAttribute('role', 'region');
    this.stage.setAttribute('aria-label', layoutOnly ? 'Intersection lane map' : t('mapLabel'));
    const controls = element('div', { className: 'map-controls' }, this.zoomIn, this.zoomOut, this.locateButton,
      control(t('fit'), '↔', () => {
        if (this.onFit) {
          this.startNavigation();
          this.onFit();
        } else {
          this.fitNextResult();
          this.viewportChanged();
        }
      }), this.expandButton, control(t('resetMapView'), '↺', () => this.resetView()));
    this.expandButton.hidden = !this.onFullscreen;
    if (layoutOnly) controls.replaceChildren(this.zoomIn, this.zoomOut, control('Fit lanes', '↔', () => this.fitLanes()));
    this.expandButton.setAttribute('aria-pressed', 'false');
    this.mapMessage.setAttribute('role', 'status');
    this.mapMessage.hidden = true;
    this.credit.hidden = true;
    this.tileError.setAttribute('role', 'status');
    this.tileError.hidden = true;
    this.tileError.append(t('tileError'), button(t('retry'), () => this.replaceBasemap()));
    this.root.append(element('style', { text: `${upstreamCss}\n${css}` }), this.stage, controls, this.mapMessage,
      element('div', { className: 'map-footer' }, this.tileError, this.credit));
    this.stage.addEventListener('keydown', event => this.handleKeys(event));
    // Leaflet settles these gestures asynchronously. Invalidate pending geolocation and fit requests at input time.
    this.stage.addEventListener('wheel', event => this.handleWheel(event), { passive: false });
    this.stage.addEventListener('dblclick', () => this.startNavigation(), true);
    this.stage.addEventListener('touchstart', event => {
      if (event.touches.length > 1) this.startNavigation();
    }, { capture: true, passive: true });
  }

  get navigationRevision(): number { return this.viewRevision; }

  mount(): void {
    if (!this.stage.isConnected || this.mapView) return;
    const map = leafletMap(this.stage, {
      attributionControl: false, zoomControl: false, keyboard: false, trackResize: false, scrollWheelZoom: false,
      minZoom: 0, maxZoom: MAX_ZOOM, zoomAnimation: false, fadeAnimation: false,
    });
    this.mapView = map;
    this.rasterPane = map.createPane('its-g5-raster');
    this.rasterPane.classList.add('map-tiles');
    this.rasterPane.style.zIndex = '200';
    this.rasterPane.setAttribute('aria-hidden', 'true');
    this.trailLayer = layerGroup().addTo(map);
    this.laneLayer = new LaneOverlay(map, this.layoutOnly ? 0 : 17);
    this.markers = new TrafficMarkers(map, points => this.refine(points), points => this.chosen(points));
    map.setView([clamp(this.view.latitude, -MAX_LAT, MAX_LAT), this.view.longitude], this.view.zoom);
    map.on('movestart', () => {
      if (this.movingAutomatically) return;
      this.startNavigation();
      this.persistOnMove = true;
    });
    map.on('moveend', () => this.settled());
    this.watcher.observe(this.stage);
    this.replaceBasemap();
    this.drawMarkers();
    this.drawTrails();
    this.laneLayer?.update(this.layout, this.movementStyle, this.selectedLane);
    this.syncZoom();
    this.viewportChanged();
    if (this.layoutOnly || this.checkedLocationPermission || !window.isSecureContext || !navigator.permissions || !navigator.geolocation) return;
    this.checkedLocationPermission = true;
    this.locateWhenGranted(!this.hasInitialView);
  }

  unmount(): void {
    this.watcher.disconnect();
    this.viewRevision++;
    this.fitPending = false;
    this.persistOnMove = false;
    clearTimeout(this.wheelTimer);
    this.wheelTimer = undefined;
    this.wheelDelta = 0;
    this.wheelOrigin = undefined;
    this.raster?.remove();
    this.raster = undefined;
    this.fullTrail = undefined;
    this.fullTrailWorld = undefined;
    this.clearTrails();
    this.trailLayer?.remove();
    this.trailLayer = undefined;
    this.markers?.clear();
    this.markers = undefined;
    this.mapView?.off('moveend movestart');
    this.mapView?.remove();
    this.mapView = undefined;
    this.laneLayer = undefined;
    this.rasterPane = undefined;
  }

  setExpanded(expanded: boolean): void {
    const label = t(expanded ? 'exitExpandedMap' : 'expandMap');
    this.expandButton.title = label;
    this.expandButton.setAttribute('aria-label', label);
    this.expandButton.setAttribute('aria-pressed', String(expanded));
    this.mapView?.invalidateSize();
  }

  setPadding(padding: Padding): void { this.padding = padding; }

  update(points: Observation[], clustered: boolean, truncated: boolean, extent?: Bounds, live = false, trails: CamTrail[] = []): void {
    this.trails = trails;
    this.points = points.filter(point => validCoordinates(point.latitude, point.longitude));
    this.clustered = clustered;
    this.truncated = truncated;
    this.live = live && !clustered;
    const fit = this.fitPending;
    this.fitPending = false;
    if (fit) {
      if (extent) this.fitExtent(extent);
      else if (this.points.length) this.fitExtent(this.extentOfPoints(this.points));
    }
    this.drawMarkers();
    this.drawTrails();
    this.drawMessages();
  }

  setLanes(layout?: IntersectionLayout, style?: MovementStyle, selectedLane?: number): void {
    this.layout = layout;
    this.movementStyle = style;
    this.selectedLane = selectedLane;
    this.laneLayer?.update(layout, style, selectedLane);
  }

  get zoom(): number { return this.mapView?.getZoom() ?? this.view.zoom; }

  fitLanes(): void {
    const map = this.mapView;
    if (!map || !this.layout) return;
    const paths = this.layout.lanes.flatMap(lane => unwrapPath(lane.path, this.layout?.reference_point?.[1] ?? map.getCenter().lng));
    if (!paths.length) return;
    const west = Math.min(...paths.map(point => point[1]));
    const east = Math.max(...paths.map(point => point[1]));
    this.fit([wrapLongitude(west), Math.min(...paths.map(point => point[0])),
      wrapLongitude(east), Math.max(...paths.map(point => point[0]))], MAX_ZOOM, this.layoutOnly ? 0 : 17);
  }

  setFullTrail(trail?: CamTrail): void {
    this.fullTrail = trail;
    this.fullTrailWorld = undefined;
    this.drawTrails();
  }

  fitFullTrail(): void {
    const points = this.fullTrail?.segments.flatMap(segment =>
      segment.map(([latitude, longitude]) => ({ latitude, longitude })));
    if (points?.length) this.fitExtent(this.extentOfPoints(points));
  }

  clearTrails(): void {
    this.trails = [];
    if (!this.fullTrail) this.trailLayer?.clearLayers();
  }

  fitNextResult(): void {
    this.startNavigation();
    this.fitPending = true;
  }

  fitExtent(extent: Extent): void { this.fit(extent, 16); }

  setHome(latitude?: number, longitude?: number): void {
    // Home Assistant uses (0, 0) until a location is configured.
    const home = latitude != null && longitude != null && validCoordinates(latitude, longitude) && (latitude !== 0 || longitude !== 0)
      ? { latitude, longitude, zoom: FALLBACK_VIEW.zoom } : undefined;
    if (home?.latitude === this.homeView?.latitude && home?.longitude === this.homeView?.longitude) return;
    this.homeView = home;
    if (!this.hasInitialView) this.showView(home ?? FALLBACK_VIEW);
  }

  setStorageScope(userId?: string): void {
    const key = userId ? `its_g5.map.view.v1:${location.origin}:${userId}` : undefined;
    if (key === this.storageKey) return;
    const previousKey = this.storageKey;
    this.storageKey = key;
    if (previousKey) {
      this.startNavigation();
      this.hasInitialView = false;
    }
    try {
      const serialized = key && localStorage.getItem(key);
      if (serialized) {
        const result = JSON.parse(serialized) as View | null;
        if (result && validCoordinates(result.latitude, result.longitude) && Number.isInteger(result.zoom) &&
          result.zoom >= 0 && result.zoom <= MAX_ZOOM) {
          this.startNavigation();
          this.showView(result);
          return;
        }
      }
    } catch { /* A browser may disable local storage. */ }
    if (previousKey) this.showView(this.homeView ?? FALLBACK_VIEW);
  }

  private resetView(): void {
    this.startNavigation();
    try {
      if (this.storageKey) localStorage.removeItem(this.storageKey);
    } catch { /* A browser may disable local storage. */ }
    this.showView(this.homeView ?? FALLBACK_VIEW);
    this.locateWhenGranted(true);
  }

  private locateWhenGranted(requested: boolean): void {
    if (!requested || !window.isSecureContext || !navigator.permissions || !navigator.geolocation) return;
    const revision = this.viewRevision;
    const map = this.mapView;
    void navigator.permissions.query({ name: 'geolocation' }).then(permission => {
      if (permission.state === 'granted' && this.mapView === map && this.viewRevision === revision) return this.locate(true);
    }).catch(() => undefined);
  }

  private async locate(automatic = false): Promise<void> {
    const map = this.mapView;
    if (!map || this.locateButton.disabled) return;
    if (!automatic) this.startNavigation();
    const revision = this.viewRevision;
    this.locateButton.disabled = true;
    const position = await devicePosition();
    this.locateButton.disabled = false;
    if (this.viewRevision !== revision || this.mapView !== map) return;
    if (position && validCoordinates(position.latitude, position.longitude)) {
      const { latitude, longitude, accuracy } = position;
      const metres = WORLD_METRES * Math.cos(clamp(latitude, -MAX_LAT, MAX_LAT) * Math.PI / 180);
      const span = Math.max(100, Math.min(this.stage.clientWidth, this.stage.clientHeight));
      const zoom = clamp(Math.floor(Math.log2(metres * span / (256 * 3 * Math.max(accuracy || 1, 1)))), 7, 14);
      this.hasInitialView = true;
      this.showView({ latitude, longitude, zoom });
    } else if (!automatic) {
      this.locationNotice = t(this.homeView ? 'locationHome' : 'locationFallback');
      this.showView(this.homeView ?? FALLBACK_VIEW);
      this.drawMessages();
    }
  }

  configure(settings: Settings): void {
    const { tile_url: url = '', tile_attribution: credit = '' } = settings;
    const source: Basemap = !url && settings.use_default_tiles !== false ? { kind: 'ha' }
      : credit && tileTemplate(url) ? { kind: 'custom', url } : { kind: 'grid' };
    const changed = !this.basemap || this.basemap.kind !== source.kind ||
      (this.basemap.kind === 'custom' && source.kind === 'custom' && this.basemap.url !== source.url);
    this.basemap = source;
    this.credit.hidden = false;
    if (source.kind === 'ha') {
      if (changed) this.credit.replaceChildren(link(t('osmAttribution'), 'https://www.openstreetmap.org/copyright'),
        ' · ', link(t('reportMapIssue'), 'https://www.openstreetmap.org/fixthemap'));
    } else this.credit.textContent = source.kind === 'custom' ? credit : t('offlineMap');
    if (changed) this.replaceBasemap();
  }

  bounds(): Bounds | undefined {
    if (this.fitPending || !this.mapView || !this.stage.clientWidth || !this.stage.clientHeight) return undefined;
    const view = this.mapView.getBounds();
    const fullWorld = view.getEast() - view.getWest() >= WORLD_WIDTH;
    return [fullWorld ? -180 : wrapLongitude(view.getWest()), clamp(view.getSouth(), -MAX_LAT, MAX_LAT),
      fullWorld ? 180 : wrapLongitude(view.getEast()), clamp(view.getNorth(), -MAX_LAT, MAX_LAT)];
  }

  private drawMarkers(): void { this.markers?.update(this.points, this.clustered, this.truncated, this.live); }

  private drawTrails(): void {
    const layer = this.trailLayer;
    const map = this.mapView;
    if (!layer || !map) return;
    const center = map.getCenter().lng;
    if (this.fullTrail) {
      const longitude = this.fullTrail.segments.at(-1)?.at(-1)?.[1];
      if (longitude == null) return;
      const world = closestLongitude(longitude, center);
      if (this.fullTrailWorld === world) return;
      this.fullTrailWorld = world;
    }
    layer.clearLayers();
    for (const trail of this.fullTrail ? [this.fullTrail] : this.trails) {
      const paths = trail.segments.map(segment => {
        let around = center;
        return [...segment].reverse().map(([lat, lon]): [number, number] => {
          around = closestLongitude(lon, around);
          return [lat, around];
        }).reverse();
      });
      // Leaflet's overlay pane places these paths above tiles and below markers.
      polyline(paths, { interactive: false, className: 'cam-trail-outline', weight: 6, smoothFactor: this.fullTrail ? 1 : 0 }).addTo(layer);
      polyline(paths, { interactive: false, className: this.fullTrail ? 'cam-trail cam-trail-full' : 'cam-trail', weight: 3, smoothFactor: this.fullTrail ? 1 : 0 }).addTo(layer);
    }
  }

  private drawMessages(): void {
    if (this.locationNotice !== this.mapMessage.textContent) this.mapMessage.textContent = this.locationNotice;
    this.mapMessage.hidden = !this.locationNotice;
  }

  private replaceBasemap(): void {
    const map = this.mapView;
    if (!map || !this.basemap) return;
    this.raster?.remove();
    this.tileError.hidden = true;
    this.rasterPane?.classList.toggle('default-tiles', this.basemap.kind === 'ha');
    this.raster = createBasemap(this.basemap, map, this.fetchTile, failed => { this.tileError.hidden = !failed; });
    this.raster.addTo(map);
  }

  private syncZoom(): void {
    const zoom = this.mapView?.getZoom() ?? this.view.zoom;
    this.zoomIn.disabled = zoom >= MAX_ZOOM;
    this.zoomOut.disabled = zoom <= 0;
  }

  private startNavigation(): void {
    this.viewRevision++;
    this.fitPending = false;
    this.hasInitialView = true;
    this.locationNotice = '';
    this.drawMessages();
  }

  private settled(): void {
    const map = this.mapView;
    if (!map) return;
    const { lat, lng } = map.getCenter();
    this.view = { latitude: clamp(lat, -MAX_LAT, MAX_LAT), longitude: wrapLongitude(lng), zoom: map.getZoom() };
    if (this.persistOnMove) {
      this.persistOnMove = false;
      this.saveView();
    }
    this.drawMarkers();
    this.drawTrails();
    this.laneLayer?.update(this.layout, this.movementStyle, this.selectedLane);
    this.syncZoom();
    this.viewportChanged();
  }

  private showView(view: View): void {
    this.view = view;
    const map = this.mapView;
    if (map) this.changeView(() => map.setView([clamp(view.latitude, -MAX_LAT, MAX_LAT), closestLongitude(view.longitude, map.getCenter().lng)], view.zoom, { animate: false }));
  }

  private changeView(action: () => void, save = false): void {
    const previous = this.view;
    this.movingAutomatically = true;
    this.persistOnMove = false;
    try { action(); }
    finally {
      this.movingAutomatically = false;
    }
    if (save && previous !== this.view) this.saveView();
  }

  private saveView(): void {
    try {
      if (this.storageKey) localStorage.setItem(this.storageKey, JSON.stringify(this.view));
    } catch { /* A browser may disable local storage. */ }
  }

  private shiftZoom(step: number): void {
    const map = this.mapView;
    if (!map) return;
    this.startNavigation();
    this.changeView(() => map.setZoom(clamp(map.getZoom() + step, 0, MAX_ZOOM), { animate: false }), true);
  }

  private handleWheel(event: WheelEvent): void {
    const map = this.mapView;
    if (!map) return;
    event.preventDefault();
    const delta = DomEvent.getWheelDelta(event);
    if (!delta) return;
    this.startNavigation();
    this.wheelDelta += delta;
    this.wheelOrigin = map.mouseEventToContainerPoint(event);
    if (this.wheelTimer !== undefined) return;
    this.wheelTimer = window.setTimeout(() => {
      this.wheelTimer = undefined;
      const step = Math.sign(this.wheelDelta) * Math.min(3, Math.ceil(Math.abs(this.wheelDelta) / 160));
      const zoom = clamp(map.getZoom() + step, 0, MAX_ZOOM);
      this.wheelDelta = 0;
      const origin = this.wheelOrigin;
      this.wheelOrigin = undefined;
      if (zoom !== map.getZoom() && origin) this.changeView(() => map.setZoomAround(origin, zoom, { animate: false }), true);
    }, 40);
  }

  private handleKeys(event: KeyboardEvent): void {
    const map = this.mapView;
    if (!map || event.target !== this.stage || event.altKey || event.ctrlKey || event.metaKey) return;
    if (['+', '=', '-'].includes(event.key)) {
      event.preventDefault();
      this.shiftZoom(event.key === '-' ? -1 : 1);
      return;
    }
    const offsets: Record<string, [number, number]> = { ArrowLeft: [-80, 0], ArrowRight: [80, 0], ArrowUp: [0, -80], ArrowDown: [0, 80] };
    if (!Object.hasOwn(offsets, event.key)) return;
    event.preventDefault();
    this.startNavigation();
    this.changeView(() => map.panBy(offsets[event.key], { animate: false }), true);
  }

  private extentOfPoints(points: Pick<Observation, 'latitude' | 'longitude'>[]): Bounds {
    let south = 90;
    let north = -90;
    const longitudes = [];
    for (const point of points) {
      south = Math.min(south, point.latitude);
      north = Math.max(north, point.latitude);
      longitudes.push(wrapLongitude(point.longitude));
    }
    longitudes.sort((a, b) => a - b);
    let gapIndex = longitudes.length - 1;
    let gap = longitudes[0] + WORLD_WIDTH - longitudes[gapIndex];
    for (let index = 0; index + 1 < longitudes.length; index++) {
      const width = longitudes[index + 1] - longitudes[index];
      if (width > gap) { gap = width; gapIndex = index; }
    }
    return [longitudes[(gapIndex + 1) % longitudes.length], south, longitudes[gapIndex], north];
  }

  private refine(points: Observation[]): void {
    const map = this.mapView;
    if (!map) return;
    this.fit(this.extentOfPoints(points), MAX_ZOOM, map.getZoom() + 1);
  }

  private fit(extent: Extent, maxZoom: number, minZoom = 0): void {
    const map = this.mapView;
    if (!map) return;
    const [west, south, east, north] = Array.isArray(extent) ? extent : [extent.west, extent.south, extent.east, extent.north];
    if (!validCoordinates(south, west) || !validCoordinates(north, east) || north < south) return;
    const edge = east < west ? east + WORLD_WIDTH : east;
    const midpoint = (west + edge) / 2;
    const shift = closestLongitude(midpoint, map.getCenter().lng) - midpoint;
    const bounds: LatLngBoundsExpression = [[clamp(south, -MAX_LAT, MAX_LAT), west + shift], [clamp(north, -MAX_LAT, MAX_LAT), edge + shift]];
    const width = this.stage.clientWidth;
    const height = this.stage.clientHeight;
    const topLeft: [number, number] = [Math.min(width * .2, this.padding.left ?? 32), Math.min(height * .42, this.padding.top ?? 32)];
    const bottomRight: [number, number] = [Math.min(width * .32, this.padding.right ?? 54), Math.min(height * .22, this.padding.bottom ?? 36)];
    this.startNavigation();
    this.changeView(() => {
      map.fitBounds(bounds, { paddingTopLeft: topLeft, paddingBottomRight: bottomRight, maxZoom, animate: false });
      if (map.getZoom() < minZoom) map.setZoom(minZoom, { animate: false });
    }, true);
  }
}
