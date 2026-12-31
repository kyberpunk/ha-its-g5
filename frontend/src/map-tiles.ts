import { Coords, DoneCallback, GridLayer, Map as LeafletMap, point, TileEvent } from 'leaflet';

const HA_TILE_URL = '/api/map_tiles/raster/{z}/{x}/{y}.png';

export type Basemap = { kind: 'ha' } | { kind: 'grid' } | { kind: 'custom'; url: string };
export type AuthenticatedTile = (path: string, signal: AbortSignal) => Promise<Response>;

export function tileTemplate(url: string): boolean {
  if (!['{z}', '{x}', '{y}'].every(piece => url.includes(piece))) return false;
  try {
    const parsed = new URL(url.replace(/\{[zxy]\}/g, '0'));
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !/[{}]/.test(parsed.href);
  } catch {
    return false;
  }
}

class CoordinateGrid extends GridLayer {
  constructor(private readonly mapView: LeafletMap) {
    super({ pane: 'its-g5-raster' });
  }

  override createTile({ x, y, z }: Coords): HTMLElement {
    const tile = document.createElement('div');
    tile.className = 'coordinate-tile';
    const size = this.getTileSize();
    const { lat, lng } = this.mapView.unproject(point(x * size.x, y * size.y), z);
    const places = Math.max(0, Math.min(5, Math.floor(z / 3) - 1));
    const label = document.createElement('span');
    label.textContent = `${lat.toFixed(places)}°, ${lng.toFixed(places)}°`;
    tile.append(label);
    return tile;
  }
}

interface TileWork {
  dispose(): void;
}

class RasterTiles extends GridLayer {
  private readonly active = new Map<HTMLElement, TileWork>();
  private readonly failures = new Set<HTMLElement>();

  constructor(private readonly source: Exclude<Basemap, { kind: 'grid' }>,
    private readonly fetchTile: AuthenticatedTile, private readonly reportError: (failed: boolean) => void) {
    super({ pane: 'its-g5-raster', updateWhenIdle: true, keepBuffer: 1 });
    this.on('tileunload', ({ tile }: TileEvent) => this.disposeTile(tile));
  }

  override createTile({ z, x, y }: Coords, complete: DoneCallback): HTMLImageElement {
    const image = document.createElement('img');
    image.alt = '';
    image.draggable = false;
    image.referrerPolicy = 'no-referrer';
    const controller = new AbortController();
    let sourceUrl: string | undefined;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled || controller.signal.aborted) return;
      settled = true;
      image.onload = image.onerror = null;
      if (error) {
        this.failures.add(image);
        this.reportError(true);
      }
      complete(error ?? undefined, image);
    };
    this.active.set(image, {
      dispose: () => {
        controller.abort();
        image.onload = image.onerror = null;
        image.removeAttribute('src');
        if (sourceUrl) URL.revokeObjectURL(sourceUrl);
      },
    });
    image.onload = () => finish();
    image.onerror = () => finish(Error('Basemap tile unavailable'));
    const template = this.source.kind === 'ha' ? HA_TILE_URL : this.source.url;
    const url = template.replaceAll('{z}', String(z)).replaceAll('{x}', String(x)).replaceAll('{y}', String(y));
    if (this.source.kind === 'ha') {
      void Promise.resolve().then(() => controller.signal.aborted ? undefined : this.fetchTile(url, controller.signal)).then(async response => {
        if (controller.signal.aborted) return;
        if (!response?.ok) throw Error('Basemap tile unavailable');
        const data = await response.blob();
        if (controller.signal.aborted) return;
        sourceUrl = URL.createObjectURL(data);
        image.src = sourceUrl;
      }).catch(() => finish(Error('Basemap tile unavailable')));
    } else image.src = url;
    return image;
  }

  private disposeTile(tile: HTMLElement): void {
    this.active.get(tile)?.dispose();
    this.active.delete(tile);
    if (this.failures.delete(tile) && !this.failures.size) this.reportError(false);
  }

  override onRemove(map: LeafletMap): this {
    for (const tile of this.active.keys()) this.disposeTile(tile);
    return super.onRemove(map);
  }
}

export function createBasemap(source: Basemap, map: LeafletMap, fetchTile: AuthenticatedTile,
  reportError: (failed: boolean) => void): GridLayer {
  return source.kind === 'grid' ? new CoordinateGrid(map) : new RasterTiles(source, fetchTile, reportError);
}
