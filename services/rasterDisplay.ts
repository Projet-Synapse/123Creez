// Image d'affichage unique d'un calque pixel. Les tuiles enregistrées restent
// séparées ; seule leur présentation est regroupée pour éviter les jointures.
export interface DisplayRaster {
  tile: number;
  w?: number;
  h?: number;
  tiles?: Record<string, string>;
}

export interface DisplayImage {
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RasterBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  entries: { url: string; x: number; y: number; width: number; height: number }[];
}

export function rasterDisplayBounds(raster: DisplayRaster): RasterBounds | null {
  const t = raster.tile || 256;
  const entries: RasterBounds['entries'] = [];
  for (const [k, url] of Object.entries(raster.tiles ?? {})) {
    if (!url || typeof url !== 'string') continue;
    const [tx, ty] = k.split(',').map(Number);
    if (!Number.isFinite(tx) || !Number.isFinite(ty)) continue;
    const x = tx * t, y = ty * t;
    const width = raster.w != null ? Math.min(t, raster.w - x) : t;
    const height = raster.h != null ? Math.min(t, raster.h - y) : t;
    if (width <= 0 || height <= 0) continue;
    entries.push({ url, x, y, width, height });
  }
  if (entries.length === 0) return null;
  const x = Math.min(...entries.map(e => e.x));
  const y = Math.min(...entries.map(e => e.y));
  const right = Math.max(...entries.map(e => e.x + e.width));
  const bottom = Math.max(...entries.map(e => e.y + e.height));
  return { x, y, width: right - x, height: bottom - y, entries };
}

/** Limite mémoire de l'image regroupée (affichage). */
export const MAX_COMPOSITE_PIXELS = 4096 * 4096;

export class CompositeCache {
  private cache = new WeakMap<object, { key: string; promise: Promise<DisplayImage | null>; value?: DisplayImage | null }>();

  get(
    raster: DisplayRaster,
    render: (b: RasterBounds) => Promise<string> | string,
  ): Promise<DisplayImage | null> {
    const obj = raster.tiles;
    if (!obj) return Promise.resolve(null);
    const key = [raster.tile, raster.w, raster.h].join(',');
    const hit = this.cache.get(obj);
    if (hit && hit.key === key) return hit.promise;
    const b = rasterDisplayBounds(raster);
    let promise: Promise<DisplayImage | null>;
    if (!b || b.width * b.height > MAX_COMPOSITE_PIXELS) {
      promise = Promise.resolve(null);
    } else if (b.entries.length === 1 && b.entries[0].width === (raster.tile || 256) && b.entries[0].height === (raster.tile || 256)) {
      const e = b.entries[0];
      promise = Promise.resolve({ url: e.url, x: e.x, y: e.y, width: e.width, height: e.height });
    } else {
      promise = Promise.resolve()
        .then(() => render(b))
        .then(url => ({ url, x: b.x, y: b.y, width: b.width, height: b.height }))
        .catch(() => null);
    }
    const entry: { key: string; promise: Promise<DisplayImage | null>; value?: DisplayImage | null } = { key, promise };
    this.cache.set(obj, entry);
    void promise.then(v => { entry.value = v; });
    return promise;
  }

  peek(raster: DisplayRaster): DisplayImage | null {
    if (!raster.tiles) return null;
    const hit = this.cache.get(raster.tiles);
    const key = [raster.tile, raster.w, raster.h].join(',');
    return hit && hit.key === key ? hit.value ?? null : null;
  }
}
