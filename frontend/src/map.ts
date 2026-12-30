import { Bounds, Observation, Settings } from './contracts';
import { button, element } from './dom';
import { t } from './strings';

const MAX_LAT = 85.05112878;
const TILE_SIZE = 256;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function world(latitude: number, longitude: number): [number, number] {
  const sine = Math.sin(clamp(latitude, -MAX_LAT, MAX_LAT) * Math.PI / 180);
  return [(longitude + 180) / 360, 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)];
}

function degrees(x: number, y: number): [number, number] {
  return [clamp(x * 360 - 180, -180, 180), Math.atan(Math.sinh(Math.PI * (1 - 2 * clamp(y, 0, 1)))) * 180 / Math.PI];
}

export function tileTemplate(url: string): boolean {
  if (!['{z}', '{x}', '{y}'].every(piece => url.includes(piece))) return false;
  try {
    const parsed = new URL(url.replace(/\{[zxy]\}/g, '0'));
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !/[{}]/.test(parsed.href);
  } catch {
    return false;
  }
}

function markerKind(point: Observation): 'derived' | 'event' | 'infrastructure' | 'station' {
  if (point.derived) return 'derived';
  if (point.role === 'event') return 'event';
  if (point.role === 'intersection') return 'infrastructure';
  return 'station';
}

export class TrafficMap {
  readonly root = element('section', { className: 'traffic-map' });
  private readonly stage = element('div', { className: 'map-stage' });
  private readonly tileLayer = element('div', { className: 'map-tiles' });
  private readonly markerLayer = element('div', { className: 'map-markers' });
  private readonly credit = element('div', { className: 'map-credit' });
  private readonly mapMessage = element('div', { className: 'map-message' });
  private readonly watcher = new ResizeObserver(() => this.draw());
  private readonly tiles = new Map<string, HTMLImageElement>();
  private points: Observation[] = [];
  private center: [number, number] = [0.5, 0.5];
  private zoom = 1;
  private tileUrl = '';
  private tileAttribution = '';
  private tileError = false;
  private clustered = false;
  private truncated = false;
  private hasFit = false;
  private drag?: { x: number; y: number; center: [number, number] };

  constructor(private readonly viewportChanged: () => void, private readonly chosen: (points: Observation[]) => void) {
    this.stage.tabIndex = 0;
    this.stage.setAttribute('role', 'region');
    this.stage.setAttribute('aria-label', t('mapLabel'));
    this.tileLayer.setAttribute('aria-hidden', 'true');
    const controls = element('div', { className: 'map-controls' });
    const zoomIn = button('+', () => this.shiftZoom(1));
    zoomIn.setAttribute('aria-label', t('zoomIn'));
    const zoomOut = button('−', () => this.shiftZoom(-1));
    zoomOut.setAttribute('aria-label', t('zoomOut'));
    controls.append(zoomIn, zoomOut, button(t('fit'), () => this.fit(this.points)));
    this.stage.append(this.tileLayer, this.markerLayer, controls, this.mapMessage, this.credit);
    this.root.append(this.stage);
    this.stage.addEventListener('pointerdown', event => {
      if ((event.target as HTMLElement).closest('button') || event.button !== 0) return;
      this.drag = { x: event.clientX, y: event.clientY, center: [...this.center] };
      this.stage.setPointerCapture(event.pointerId);
    });
    this.stage.addEventListener('pointermove', event => {
      if (!this.drag) return;
      this.center = [
        clamp(this.drag.center[0] + (this.drag.x - event.clientX) / this.scale, 0, 1),
        clamp(this.drag.center[1] + (this.drag.y - event.clientY) / this.scale, 0, 1),
      ];
      this.draw();
    });
    const finishDrag = () => {
      if (!this.drag) return;
      this.drag = undefined;
      this.viewportChanged();
    };
    this.stage.addEventListener('pointerup', finishDrag);
    this.stage.addEventListener('pointercancel', finishDrag);
    this.stage.addEventListener('keydown', event => {
      if (event.target !== this.stage) return;
      const axes: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      if (Object.hasOwn(axes, event.key)) {
        event.preventDefault();
        const [x, y] = axes[event.key];
        this.center = [clamp(this.center[0] + x * 80 / this.scale, 0, 1), clamp(this.center[1] + y * 80 / this.scale, 0, 1)];
        this.changed();
      } else if (['+', '=', '-'].includes(event.key)) {
        event.preventDefault();
        this.shiftZoom(event.key === '-' ? -1 : 1);
      }
    });
  }

  mount(): void { this.watcher.observe(this.stage); }
  unmount(): void { this.watcher.disconnect(); }

  update(points: Observation[], clustered: boolean, truncated: boolean): void {
    this.points = points.filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude));
    this.clustered = clustered;
    this.truncated = truncated;
    if (!this.hasFit && this.points.length) {
      this.hasFit = true;
      this.fit(this.points);
    } else this.draw();
  }

  resetFit(): void {
    this.hasFit = false;
    this.center = [0.5, 0.5];
    this.zoom = 1;
  }

  configure(settings: Settings): void {
    const template = settings.tile_url && tileTemplate(settings.tile_url) ? settings.tile_url : '';
    if (template === this.tileUrl && settings.tile_attribution === this.tileAttribution) return;
    this.tileUrl = template;
    this.tileAttribution = settings.tile_attribution || '';
    this.tileError = false;
    this.draw();
  }

  bounds(): Bounds | undefined {
    if (!this.hasFit || !this.stage.clientWidth) return undefined;
    const [left, top] = this.origin();
    const [west, north] = degrees(left / this.scale, top / this.scale);
    const [east, south] = degrees((left + this.stage.clientWidth) / this.scale, (top + this.stage.clientHeight) / this.scale);
    return [west, south, east, north];
  }

  private get scale(): number { return TILE_SIZE * 2 ** this.zoom; }

  private origin(): [number, number] {
    return [this.center[0] * this.scale - this.stage.clientWidth / 2, this.center[1] * this.scale - this.stage.clientHeight / 2];
  }

  private fit(points: Observation[]): void {
    if (!points.length) return;
    const positions = points.map(point => world(point.latitude, point.longitude));
    const x = positions.map(position => position[0]);
    const y = positions.map(position => position[1]);
    const left = Math.min(...x), right = Math.max(...x), top = Math.min(...y), bottom = Math.max(...y);
    const width = Math.max(100, this.stage.clientWidth - 96);
    const height = Math.max(100, this.stage.clientHeight - 96);
    const scale = Math.min(width / Math.max(right - left, Number.EPSILON), height / Math.max(bottom - top, Number.EPSILON));
    this.center = [(left + right) / 2, (top + bottom) / 2];
    this.zoom = clamp(Math.floor(Math.log2(scale / TILE_SIZE)), 0, 16);
    this.changed();
  }

  private shiftZoom(step: number): void {
    this.zoom = clamp(this.zoom + step, 0, 19);
    this.changed();
  }

  private changed(): void {
    this.draw();
    this.viewportChanged();
  }

  private drawTiles(left: number, top: number, width: number, height: number): void {
    const visible = new Set<string>();
    if (this.tileUrl && this.tileAttribution) {
      const count = 2 ** this.zoom;
      for (let x = Math.max(0, Math.floor(left / TILE_SIZE)); x < Math.min(count, Math.ceil((left + width) / TILE_SIZE)); x++) {
        for (let y = Math.max(0, Math.floor(top / TILE_SIZE)); y < Math.min(count, Math.ceil((top + height) / TILE_SIZE)); y++) {
          const url = this.tileUrl.replaceAll('{z}', String(this.zoom)).replaceAll('{x}', String(x)).replaceAll('{y}', String(y));
          visible.add(url);
          let tile = this.tiles.get(url);
          if (!tile) {
            tile = element('img');
            tile.alt = '';
            tile.draggable = false;
            tile.referrerPolicy = 'no-referrer';
            tile.addEventListener('error', () => { this.tileError = true; this.drawMessages(); });
            tile.src = url;
            this.tiles.set(url, tile);
            this.tileLayer.append(tile);
          }
          tile.style.transform = `translate(${x * TILE_SIZE - left}px,${y * TILE_SIZE - top}px)`;
        }
      }
    }
    for (const [url, tile] of this.tiles) {
      if (visible.has(url)) continue;
      tile.remove();
      this.tiles.delete(url);
    }
  }

  private drawMessages(): void {
    this.credit.textContent = this.tileUrl && this.tileAttribution ? this.tileAttribution : t('offlineMap');
    this.mapMessage.textContent = [
      this.points.length ? '' : t('noPositions'),
      this.truncated ? t('limited') : '',
      this.tileError ? t('tileError') : '',
    ].filter(Boolean).join(' ');
    this.mapMessage.hidden = !this.mapMessage.textContent;
  }

  private draw(): void {
    const width = this.stage.clientWidth, height = this.stage.clientHeight;
    if (!width || !height) return;
    const [left, top] = this.origin();
    this.drawTiles(left, top, width, height);
    const clusters = new Map<string, { x: number; y: number; observations: Observation[] }>();
    for (const point of this.points) {
      const projected = world(point.latitude, point.longitude);
      const x = projected[0] * this.scale - left, y = projected[1] * this.scale - top;
      if (x < 0 || y < 0 || x > width || y > height) continue;
      const key = this.clustered
        ? `${Math.floor(x / 54)}/${Math.floor(y / 54)}`
        : `${point.latitude}/${point.longitude}`;
      const cluster = clusters.get(key);
      if (cluster) cluster.observations.push(point);
      else clusters.set(key, { x, y, observations: [point] });
    }
    const markers = document.createDocumentFragment();
    for (const { x, y, observations } of clusters.values()) {
      const point = observations[0];
      const kind = markerKind(point);
      const name = kind === 'station' ? t('stationPosition') : t(kind);
      const label = observations.length > 1 ? t('cluster', { count: observations.length }) : `${name} · ${point.message_type ?? t('unknown')} · ${point.receiver}`;
      const symbol = { station: '●', event: '◆', infrastructure: '■', derived: '◇' }[kind];
      const marker = button(observations.length > 1 ? String(observations.length) : symbol, () => this.chosen(observations), `marker ${observations.length > 1 ? 'cluster' : kind}`);
      marker.title = label;
      marker.setAttribute('aria-label', label);
      marker.style.left = `${x}px`;
      marker.style.top = `${y}px`;
      markers.append(marker);
    }
    this.markerLayer.replaceChildren(markers);
    this.drawMessages();
  }
}
