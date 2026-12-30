// Compatibilité ascendante : une version plus récente de l'appli peut ajouter
// des champs au JSON de la toile. Cette version ne les connaît pas, mais elle
// ne doit JAMAIS les effacer en réenregistrant. On recopie donc, depuis la
// version déjà stockée, tout champ inconnu absent de la nouvelle donnée —
// sans jamais ressusciter un champ connu volontairement retiré.

export const KNOWN_CANVAS_KEYS = ['meta', 'layers', 'activeLayerId', 'groups'] as const;
export const KNOWN_LAYER_KEYS = [
  'id', 'name', 'visible', 'opacity', 'strokes', 'images', 'shapes', 'texts', 'groupId', 'kind', 'raster',
] as const;
export const KNOWN_META_KEYS = [
  'id', 'name', 'folderId', 'createdAt', 'updatedAt', 'width', 'height',
  'thumbnailColor', 'strokeCount', 'thumbnail', 'thumbAt', 'drawingTime', 'transparentBg',
] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function copyUnknown(next: Obj, prev: Obj, known: readonly string[]): Obj {
  let out: Obj | null = null;
  for (const k of Object.keys(prev)) {
    if (k in next || known.includes(k)) continue;
    if (!out) out = { ...next };
    out[k] = prev[k];
  }
  return out ?? next;
}

export function preserveUnknownFields<T>(next: T, prev: unknown): T {
  if (!isObj(next) || !isObj(prev)) return next;
  let out: Obj = copyUnknown(next, prev, KNOWN_CANVAS_KEYS);

  if (isObj(next.meta) && isObj(prev.meta)) {
    const meta = copyUnknown(next.meta, prev.meta, KNOWN_META_KEYS);
    if (meta !== next.meta) out = { ...out, meta };
  }

  if (Array.isArray(next.layers) && Array.isArray(prev.layers)) {
    const prevById = new Map<string, Obj>();
    for (const l of prev.layers) {
      if (isObj(l) && typeof l.id === 'string') prevById.set(l.id, l);
    }
    let changed = false;
    const layers = next.layers.map(l => {
      if (!isObj(l) || typeof l.id !== 'string') return l;
      const p = prevById.get(l.id);
      if (!p) return l;
      const merged = copyUnknown(l, p, KNOWN_LAYER_KEYS);
      if (merged !== l) changed = true;
      return merged;
    });
    if (changed) out = { ...out, layers };
  }

  return out as T;
}
