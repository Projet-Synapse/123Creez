// État sérialisable d'un calque en pixels (tuiles 256×256) et opérations
// haut niveau : trait, remplissage zone fermée, pipette, rastérisation d'un
// calque vectoriel, fusion de calques pixel. Indépendant de React Native.
import {
  TILE, RasterLayerData, Rgba, DabStyle,
  createRasterLayer, parseColor, stampSegment, floodFill,
  compositeRasterLayer, samplePixel, pruneEmptyTiles, hashTile, tileKey, normalizeFillExpansion,
} from './rasterTiles';

export interface RasterState {
  w: number;
  h: number;
  tile: number;
  /** Tuiles locales : clé "tx,ty" -> dataURL PNG/WebP. */
  tiles: Record<string, string>;
  /** Empreinte par tuile (pour synchro incrémentale des tuiles modifiées). */
  hashes?: Record<string, string>;
  /** Chemins Supabase Storage par tuile (rempli par la synchro). */
  remoteTiles?: Record<string, string>;
}

export interface TileCodec {
  encode: (rgba: Uint8ClampedArray) => string;
  decode: (dataUrl: string) => Promise<Uint8ClampedArray | null>;
}

export interface RasterPoint {
  x: number;
  y: number;
  pressure?: number;
}

export interface RasterStroke {
  points: RasterPoint[];
  color: string;
  size: number;
  opacity: number;
  tool: string;
}

export function createRasterState(w: number, h: number): RasterState {
  return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)), tile: TILE, tiles: {}, hashes: {} };
}

// Cache dataURL → pixels : évite de redécoder les tuiles qu'on vient d'encoder
// et permet une pipette synchrone instantanée.
const bufferCache = new Map<string, Uint8ClampedArray>();
const CACHE_MAX = 256;
function remember(url: string, buf: Uint8ClampedArray) {
  bufferCache.delete(url);
  bufferCache.set(url, buf);
  while (bufferCache.size > CACHE_MAX) {
    const oldest = bufferCache.keys().next().value;
    if (oldest !== undefined) bufferCache.delete(oldest);
    else break;
  }
}

export function styleForStroke(s: RasterStroke): DabStyle {
  return {
    color: parseColor(s.color),
    size: s.size,
    opacity: s.opacity,
    hardness: s.tool === 'pencil' ? 1 : 0.85,
    aliased: s.tool === 'pencil',
    erase: s.tool === 'eraser',
  };
}

async function loadTilesIntoLayer(
  state: RasterState,
  keys: Iterable<string>,
  codec: TileCodec,
): Promise<RasterLayerData> {
  const layer = createRasterLayer(state.w, state.h);
  for (const k of keys) {
    const url = state.tiles[k];
    if (!url) continue;
    let buf = bufferCache.get(url);
    if (!buf) {
      const dec = await codec.decode(url);
      if (!dec) continue;
      buf = dec;
      remember(url, buf);
    }
    layer.tiles.set(k, buf.slice());
  }
  return layer;
}

function commitDirtyTiles(
  state: RasterState,
  layer: RasterLayerData,
  dirty: Set<string>,
  codec: TileCodec,
): RasterState {
  if (dirty.size === 0) return state;
  pruneEmptyTiles(layer, dirty);
  const nextTiles = { ...state.tiles };
  const nextHashes = { ...(state.hashes ?? {}) };
  for (const k of dirty) {
    const buf = layer.tiles.get(k);
    if (!buf) {
      delete nextTiles[k];
      delete nextHashes[k];
    } else {
      const copy = buf.slice();
      const url = codec.encode(copy);
      remember(url, copy);
      nextTiles[k] = url;
      nextHashes[k] = hashTile(copy);
    }
  }
  return { ...state, tiles: nextTiles, hashes: nextHashes };
}

function strokeTileKeys(state: RasterState, stroke: RasterStroke): Set<string> {
  const keys = new Set<string>();
  const r = Math.max(1, stroke.size / 2 + 2);
  const maxTx = Math.floor(Math.max(0, state.w - 1) / TILE);
  const maxTy = Math.floor(Math.max(0, state.h - 1) / TILE);
  for (let i = 0; i < stroke.points.length; i++) {
    const p = stroke.points[i];
    const prev = i > 0 ? stroke.points[i - 1] : p;
    const tx0 = Math.max(0, Math.floor((Math.min(prev.x, p.x) - r) / TILE));
    const ty0 = Math.max(0, Math.floor((Math.min(prev.y, p.y) - r) / TILE));
    const tx1 = Math.min(maxTx, Math.floor((Math.max(prev.x, p.x) + r) / TILE));
    const ty1 = Math.min(maxTy, Math.floor((Math.max(prev.y, p.y) + r) / TILE));
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) keys.add(tileKey(tx, ty));
    }
  }
  return keys;
}

/** Applique un trait (pinceau, crayon ou gomme) et renvoie un NOUVEL état
    (l'ancien reste intact : l'undo par instantanés de calques fonctionne). */
export async function applyStrokeToRaster(
  state: RasterState,
  stroke: RasterStroke,
  codec: TileCodec,
  pressureCurve = 'linear',
): Promise<RasterState> {
  const pts = stroke.points;
  if (pts.length === 0) return state;
  const touched = strokeTileKeys(state, stroke);
  const layer = await loadTilesIntoLayer(state, touched, codec);
  const style = styleForStroke(stroke);
  const dirty = new Set<string>();
  let carry = 0;
  if (pts.length === 1) {
    stampSegment(layer, pts[0], pts[0], style, 0, dirty, pressureCurve);
  } else {
    for (let i = 1; i < pts.length; i++) {
      carry = stampSegment(layer, pts[i - 1], pts[i], style, carry, dirty, pressureCurve);
    }
  }
  return commitDirtyTiles(state, layer, dirty, codec);
}

/** Remplissage d'une zone fermée à (x, y) sur un calque pixel. */
export async function applyFloodFillToRaster(
  state: RasterState,
  x: number,
  y: number,
  color: string,
  opacity: number,
  codec: TileCodec,
  tolerance = 48,
  expansion?: number,
): Promise<RasterState> {
  const layer = await loadTilesIntoLayer(state, Object.keys(state.tiles), codec);
  const dirty = new Set<string>();
  const filled = floodFill(layer, x, y, parseColor(color), opacity, tolerance, dirty, normalizeFillExpansion(expansion));
  if (filled === 0) return state;
  return commitDirtyTiles(state, layer, dirty, codec);
}

/** Rastérise une liste de traits vectoriels (pinceau, crayon, gomme, remplissage)
    dans un calque pixel existant — utilisé lors de la fusion d'un calque
    vectoriel vers un calque pixel. */
export async function rasterizeStrokesIntoRaster(
  state: RasterState,
  strokes: RasterStroke[],
  codec: TileCodec,
  pressureCurve = 'linear',
): Promise<RasterState> {
  if (strokes.length === 0) return state;
  const keys = new Set<string>(Object.keys(state.tiles));
  for (const s of strokes) {
    if (s.tool === 'fill') continue;
    for (const k of strokeTileKeys(state, s)) keys.add(k);
  }
  const layer = await loadTilesIntoLayer(state, keys, codec);
  const dirty = new Set<string>();
  for (const stroke of strokes) {
    if (stroke.tool === 'fill') {
      const col = parseColor(stroke.color);
      const srcA = (col.a / 255) * Math.max(0, Math.min(1, stroke.opacity));
      if (srcA <= 0) continue;
      const maxTx = Math.floor(Math.max(0, state.w - 1) / TILE);
      const maxTy = Math.floor(Math.max(0, state.h - 1) / TILE);
      for (let ty = 0; ty <= maxTy; ty++) {
        for (let tx = 0; tx <= maxTx; tx++) {
          const k = tileKey(tx, ty);
          let t = layer.tiles.get(k);
          if (!t) { t = new Uint8ClampedArray(TILE * TILE * 4); layer.tiles.set(k, t); }
          const xEnd = Math.min(TILE, state.w - tx * TILE);
          const yEnd = Math.min(TILE, state.h - ty * TILE);
          for (let ly = 0; ly < yEnd; ly++) {
            for (let lx = 0; lx < xEnd; lx++) {
              const i = (ly * TILE + lx) * 4;
              const dA = t[i + 3] / 255;
              const outA = srcA + dA * (1 - srcA);
              if (outA <= 0) continue;
              t[i] = Math.round((col.r * srcA + t[i] * dA * (1 - srcA)) / outA);
              t[i + 1] = Math.round((col.g * srcA + t[i + 1] * dA * (1 - srcA)) / outA);
              t[i + 2] = Math.round((col.b * srcA + t[i + 2] * dA * (1 - srcA)) / outA);
              t[i + 3] = Math.round(outA * 255);
            }
          }
          dirty.add(k);
        }
      }
      continue;
    }
    const pts = stroke.points;
    if (pts.length === 0) continue;
    const style = styleForStroke(stroke);
    let carry = 0;
    if (pts.length === 1) {
      stampSegment(layer, pts[0], pts[0], style, 0, dirty, pressureCurve);
    } else {
      for (let i = 1; i < pts.length; i++) {
        carry = stampSegment(layer, pts[i - 1], pts[i], style, carry, dirty, pressureCurve);
      }
    }
  }
  return commitDirtyTiles(state, layer, dirty, codec);
}

/** Fusionne un calque pixel `src` (avec son opacité) dans `dst`. */
export async function mergeRasterStates(
  dst: RasterState,
  src: RasterState,
  srcOpacity: number,
  codec: TileCodec,
): Promise<RasterState> {
  const srcKeys = Object.keys(src.tiles);
  if (srcKeys.length === 0) return dst;
  const dstLayer = await loadTilesIntoLayer(dst, srcKeys, codec);
  const srcLayer = await loadTilesIntoLayer(src, srcKeys, codec);
  const dirty = new Set<string>();
  compositeRasterLayer(dstLayer, srcLayer, srcOpacity, dirty);
  return commitDirtyTiles(dst, dstLayer, dirty, codec);
}

/** Pipette synchrone sur un calque pixel (lit le cache mémoire de la tuile). */
export function sampleRasterStatePixel(state: RasterState, x: number, y: number): Rgba | null {
  const px = Math.floor(x);
  const py = Math.floor(y);
  if (px < 0 || py < 0 || px >= state.w || py >= state.h) return null;
  const k = tileKey(Math.floor(px / TILE), Math.floor(py / TILE));
  const url = state.tiles[k];
  if (!url) return null;
  const buf = bufferCache.get(url);
  if (!buf) return null;
  const i = ((py % TILE) * TILE + (px % TILE)) * 4;
  if (buf[i + 3] === 0) return null;
  return { r: buf[i], g: buf[i + 1], b: buf[i + 2], a: buf[i + 3] };
}

/** Précharge les tuiles d'un calque pixel dans le cache mémoire (pour la pipette). */
export async function primeRasterCache(state: RasterState, codec: TileCodec): Promise<void> {
  for (const url of Object.values(state.tiles)) {
    if (!url || bufferCache.has(url)) continue;
    const dec = await codec.decode(url);
    if (dec) remember(url, dec);
  }
}

type HasLayers = { layers?: { id: string; raster?: RasterState }[] };

/** Retire les dataURL locales avant envoi dans le JSONB Supabase (fallback
    local tant que la synchro Storage n'est pas branchée). */
export function stripRasterTiles<T extends HasLayers>(data: T): T {
  if (!Array.isArray(data?.layers)) return data;
  let changed = false;
  const layers = data.layers.map(l => {
    if (!l.raster?.tiles || Object.keys(l.raster.tiles).length === 0) return l;
    changed = true;
    const { tiles: _drop, ...rest } = l.raster;
    return { ...l, raster: { ...rest, tiles: {} } };
  });
  return changed ? { ...data, layers } : data;
}

/** Conserve les tuiles locales d'une toile lors d'un pull distant. */
export function keepLocalRasterTiles<T extends HasLayers>(remote: T, local: HasLayers | null | undefined): T {
  if (!Array.isArray(remote?.layers) || !Array.isArray(local?.layers)) return remote;
  const byId = new Map(local.layers.filter(l => l.raster).map(l => [l.id, l.raster!]));
  if (byId.size === 0) return remote;
  let changed = false;
  const layers = remote.layers.map(l => {
    const loc = byId.get(l.id);
    if (!loc || Object.keys(loc.tiles).length === 0) return l;
    if (l.raster && Object.keys(l.raster.tiles ?? {}).length > 0) return l;
    changed = true;
    return { ...l, raster: { ...(l.raster ?? loc), tiles: loc.tiles, hashes: loc.hashes } };
  });
  return changed ? { ...remote, layers } : remote;
}

export { samplePixel };
