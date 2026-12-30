// Synchronisation incrémentale des tuiles 256×256 px via Supabase Storage
// (bucket privé `creez-tiles`).
//
// Principes :
// - Chemin immuable par contenu : `<owner>/<canvas>/<layer>/<tx>_<ty>_<hash>.png`.
// - À l'envoi (push) : seules les tuiles dont le chemin diffère de `remoteTiles`
//   sont téléversées ; le JSONB de la toile ne reçoit que le manifeste `remoteTiles`
//   (jamais les dataURL).
// - À la réception (pull) : seules les tuiles absentes localement ou dont le
//   chemin a changé sont téléchargées.
// - Dégradation sûre : si le bucket `creez-tiles` n'est pas encore créé sur
//   Supabase, la synchro des toiles vectorielles continue sans erreur et les
//   tuiles locales restent intactes.
import { RasterState, keepLocalRasterTiles, stripRasterTiles } from './rasterState';

export const TILES_BUCKET = 'creez-tiles';

export interface TileStorageAdapter {
  upload: (path: string, bytes: Uint8Array, contentType: string) => Promise<{ error: { message?: string; statusCode?: number | string } | null }>;
  download: (path: string) => Promise<{ data: Uint8Array | null; error: { message?: string; statusCode?: number | string } | null }>;
}

interface LayerWithRaster {
  id: string;
  raster?: RasterState;
}

interface CanvasWithLayers {
  meta: { id: string };
  layers?: LayerWithRaster[];
}

export function tileStoragePath(
  ownerId: string,
  canvasId: string,
  layerId: string,
  key: string,
  hash: string,
): string {
  const safeKey = key.replace(',', '_');
  const safeOwner = ownerId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeCanvas = canvasId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeLayer = layerId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${safeOwner}/${safeCanvas}/${safeLayer}/${safeKey}_${hash}.png`;
}

export function dataUrlToBytes(dataUrl: string): { bytes: Uint8Array; contentType: string } | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0 || !dataUrl.startsWith('data:')) return null;
  const header = dataUrl.slice(5, comma);
  const contentType = header.split(';')[0] || 'image/png';
  const b64 = dataUrl.slice(comma + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, contentType };
}

export function bytesToDataUrl(bytes: Uint8Array, contentType = 'image/png'): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:${contentType};base64,${btoa(bin)}`;
}

function fallbackHash(dataUrl: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < dataUrl.length; i++) {
    h ^= dataUrl.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function isBucketMissingError(err: { message?: string; statusCode?: number | string } | null): boolean {
  if (!err) return false;
  const msg = (err.message ?? '').toLowerCase();
  const code = String(err.statusCode ?? '');
  return msg.includes('bucket') || msg.includes('not found') || code === '404';
}

function isAlreadyExistsError(err: { message?: string; statusCode?: number | string } | null): boolean {
  if (!err) return false;
  const msg = (err.message ?? '').toLowerCase();
  const code = String(err.statusCode ?? '');
  return msg.includes('already exists') || msg.includes('duplicate') || code === '409';
}

export interface TileUploadPlan {
  key: string;
  path: string;
  dataUrl: string;
  hash: string;
}

/** Détermine uniquement les tuiles modifiées (nouveau hash) à téléverser. */
export function planTileUploads(
  ownerId: string,
  canvasId: string,
  layerId: string,
  raster: RasterState,
): { uploads: TileUploadPlan[]; nextRemote: Record<string, string>; skipped: number } {
  const uploads: TileUploadPlan[] = [];
  const nextRemote: Record<string, string> = {};
  let skipped = 0;
  const prevRemote = raster.remoteTiles ?? {};
  for (const [key, dataUrl] of Object.entries(raster.tiles ?? {})) {
    if (!dataUrl) continue;
    const hash = raster.hashes?.[key] || fallbackHash(dataUrl);
    const path = tileStoragePath(ownerId, canvasId, layerId, key, hash);
    nextRemote[key] = path;
    if (prevRemote[key] === path) {
      skipped++;
    } else {
      uploads.push({ key, path, dataUrl, hash });
    }
  }
  return { uploads, nextRemote, skipped };
}

/** Détermine uniquement les tuiles distantes absentes localement ou modifiées. */
export function planTileDownloads(
  remote: RasterState,
  local?: RasterState | null,
): Array<{ key: string; path: string }> {
  const list: Array<{ key: string; path: string }> = [];
  const remoteMap = remote.remoteTiles ?? {};
  const localRemote = local?.remoteTiles ?? {};
  const localTiles = local?.tiles ?? {};
  for (const [key, path] of Object.entries(remoteMap)) {
    if (!path) continue;
    if (localRemote[key] === path && localTiles[key]) continue;
    list.push({ key, path });
  }
  return list;
}

/** Envoie uniquement les tuiles modifiées sur Storage et prépare le JSONB léger. */
export async function uploadCanvasTiles<T extends CanvasWithLayers>(
  storage: TileStorageAdapter,
  ownerId: string,
  data: T,
): Promise<{ dataForRemote: T; updatedLocal: T; uploaded: number; skipped: number; bucketMissing: boolean }> {
  if (!Array.isArray(data.layers)) {
    return { dataForRemote: data, updatedLocal: data, uploaded: 0, skipped: 0, bucketMissing: false };
  }
  let uploaded = 0;
  let skipped = 0;
  let bucketMissing = false;
  let localChanged = false;
  const nextLocalLayers = data.layers.slice();

  for (let i = 0; i < data.layers.length; i++) {
    const layer = data.layers[i];
    if (!layer.raster || Object.keys(layer.raster.tiles ?? {}).length === 0) continue;
    const plan = planTileUploads(ownerId, data.meta.id, layer.id, layer.raster);
    skipped += plan.skipped;
    const confirmedRemote: Record<string, string> = { ...(layer.raster.remoteTiles ?? {}) };
    // Retire les tuiles supprimées (gommées entièrement)
    for (const k of Object.keys(confirmedRemote)) {
      if (!(k in plan.nextRemote)) delete confirmedRemote[k];
    }

    for (const item of plan.uploads) {
      if (bucketMissing) break;
      const decoded = dataUrlToBytes(item.dataUrl);
      if (!decoded) continue;
      const { error } = await storage.upload(item.path, decoded.bytes, decoded.contentType);
      if (error && !isAlreadyExistsError(error)) {
        if (isBucketMissingError(error)) {
          bucketMissing = true;
          break;
        }
        continue;
      }
      confirmedRemote[item.key] = item.path;
      uploaded++;
    }

    if (!bucketMissing) {
      nextLocalLayers[i] = {
        ...layer,
        raster: { ...layer.raster, remoteTiles: confirmedRemote },
      };
      localChanged = true;
    }
  }

  const updatedLocal = localChanged ? ({ ...data, layers: nextLocalLayers } as T) : data;
  const dataForRemote = stripRasterTiles(updatedLocal);
  return { dataForRemote, updatedLocal, uploaded, skipped, bucketMissing };
}

/** Télécharge les tuiles distantes manquantes ou modifiées et fusionne avec le cache local. */
export async function downloadCanvasTiles<T extends CanvasWithLayers>(
  storage: TileStorageAdapter,
  remoteData: T,
  localData?: CanvasWithLayers | null,
): Promise<{ merged: T; downloaded: number; bucketMissing: boolean }> {
  const base = keepLocalRasterTiles(remoteData, localData);
  if (!Array.isArray(base.layers)) return { merged: base, downloaded: 0, bucketMissing: false };

  const localById = new Map<string, RasterState>();
  for (const l of localData?.layers ?? []) {
    if (l.raster) localById.set(l.id, l.raster);
  }

  let downloaded = 0;
  let bucketMissing = false;
  let changed = false;
  const nextLayers = base.layers.slice();

  for (let i = 0; i < base.layers.length; i++) {
    const layer = base.layers[i];
    if (!layer.raster?.remoteTiles || Object.keys(layer.raster.remoteTiles).length === 0) continue;
    const needed = planTileDownloads(layer.raster, localById.get(layer.id));
    if (needed.length === 0) continue;

    const nextTiles = { ...(layer.raster.tiles ?? {}) };
    for (const item of needed) {
      if (bucketMissing) break;
      const { data, error } = await storage.download(item.path);
      if (error || !data) {
        if (isBucketMissingError(error)) { bucketMissing = true; break; }
        continue;
      }
      nextTiles[item.key] = bytesToDataUrl(data, 'image/png');
      downloaded++;
      changed = true;
    }
    if (changed) {
      nextLayers[i] = { ...layer, raster: { ...layer.raster, tiles: nextTiles } };
    }
  }

  return { merged: changed ? ({ ...base, layers: nextLayers } as T) : base, downloaded, bucketMissing };
}
