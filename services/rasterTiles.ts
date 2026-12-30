// Moteur de calques en pixels — cœur pur (aucune dépendance RN / Skia).
//
// Un calque pixel est découpé en tuiles RGBA de TILE × TILE px (256 × 256),
// créées à la demande (une zone vide ne coûte rien). Les pinceaux tamponnent
// des disques le long du trait (avec gestion optionnelle de la pression par
// point) ; la gomme retire de l'alpha (destination-out) ; le pot de peinture
// remplit une zone fermée contiguë par scanline. Tout est en alpha NON
// prémultiplié, 8 bits par canal (comme ImageData).

export const TILE = 256;

export interface RasterLayerData {
  width: number;
  height: number;
  /** clé « tx,ty » → TILE*TILE*4 octets RGBA. */
  tiles: Map<string, Uint8ClampedArray>;
}

export interface Rgba { r: number; g: number; b: number; a: number }

export interface DabStyle {
  color: Rgba;
  /** Diamètre de base en px de document. */
  size: number;
  /** 0..1, multiplié à l'alpha de la couleur. */
  opacity: number;
  /** 0..1 : 1 = bord net, 0 = bord très doux. */
  hardness: number;
  erase?: boolean;
  /** Bord crénelé (outil Crayon pixel) : pas d'anticrénelage. */
  aliased?: boolean;
}

export const tileKey = (tx: number, ty: number) => `${tx},${ty}`;

export function createRasterLayer(width: number, height: number): RasterLayerData {
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), tiles: new Map() };
}

export function parseColor(hex: string, alpha = 1): Rgba {
  let h = hex.trim().replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  if (!Number.isFinite(n)) return { r: 0, g: 0, b: 0, a: Math.round(255 * alpha) };
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: Math.round(255 * a * alpha) };
}

export function rgbaToHex(c: Rgba): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

/** Applique la courbe de pression des Paramètres (linear, soft, hard, flat). */
export function applyPressureCurve(pressure: number, curve = 'linear'): number {
  const p = Math.max(0, Math.min(1, Number.isFinite(pressure) ? pressure : 1));
  switch (curve) {
    case 'flat': return 1;
    case 'soft': return Math.pow(p, 0.6);
    case 'hard': return Math.pow(p, 1.8);
    default: return p;
  }
}

/** Diamètre effectif d'un dab selon la pression (repli sur épaisseur constante). */
export function pressureDiameter(baseSize: number, pressure?: number, curve = 'linear'): number {
  if (pressure == null || !Number.isFinite(pressure) || curve === 'flat') return Math.max(0.5, baseSize);
  const k = applyPressureCurve(pressure, curve);
  return Math.max(0.5, baseSize * (0.15 + 0.85 * k));
}

function getTile(layer: RasterLayerData, tx: number, ty: number, create: boolean): Uint8ClampedArray | undefined {
  const k = tileKey(tx, ty);
  let t = layer.tiles.get(k);
  if (!t && create) { t = new Uint8ClampedArray(TILE * TILE * 4); layer.tiles.set(k, t); }
  return t;
}

/** Couverture 0..1 d'un pixel situé à la distance d du centre d'un dab. */
function coverage(d: number, radius: number, hardness: number, aliased: boolean): number {
  if (aliased) return d <= radius ? 1 : 0;
  const edge = Math.max(0.75, radius * (1 - Math.min(1, Math.max(0, hardness))));
  const inner = radius - edge;
  if (d <= inner) return 1;
  if (d >= radius + 0.5) return 0;
  return Math.max(0, Math.min(1, (radius + 0.5 - d) / (edge + 0.5)));
}

/** Pose un dab (disque) centré en (cx, cy). Ajoute les tuiles touchées à dirty. */
export function stampDab(layer: RasterLayerData, cx: number, cy: number, s: DabStyle, dirty?: Set<string>): void {
  const radius = Math.max(0.5, s.size / 2);
  const x0 = Math.max(0, Math.floor(cx - radius - 1));
  const y0 = Math.max(0, Math.floor(cy - radius - 1));
  const x1 = Math.min(layer.width - 1, Math.ceil(cx + radius + 1));
  const y1 = Math.min(layer.height - 1, Math.ceil(cy + radius + 1));
  if (x1 < x0 || y1 < y0) return;
  const srcA = (s.color.a / 255) * Math.max(0, Math.min(1, s.opacity));
  for (let y = y0; y <= y1; y++) {
    const ty = Math.floor(y / TILE);
    for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const cov = coverage(d, radius, s.hardness, !!s.aliased);
      if (cov <= 0) continue;
      const tx = Math.floor(x / TILE);
      const tile = getTile(layer, tx, ty, !s.erase);
      if (!tile) continue;
      dirty?.add(tileKey(tx, ty));
      const i = ((y - ty * TILE) * TILE + (x - tx * TILE)) * 4;
      const a = srcA * cov;
      const dA = tile[i + 3] / 255;
      if (s.erase) { tile[i + 3] = Math.round(dA * (1 - a) * 255); continue; }
      const outA = a + dA * (1 - a);
      if (outA <= 0) continue;
      tile[i] = Math.round((s.color.r * a + tile[i] * dA * (1 - a)) / outA);
      tile[i + 1] = Math.round((s.color.g * a + tile[i + 1] * dA * (1 - a)) / outA);
      tile[i + 2] = Math.round((s.color.b * a + tile[i + 2] * dA * (1 - a)) / outA);
      tile[i + 3] = Math.round(outA * 255);
    }
  }
}

/** Tamponne de `from` à `to` avec un espacement de 25 % du diamètre.
    Si les points portent une pression (`pressure`), le diamètre est interpolé
    le long du segment selon `pressureCurve`. */
export function stampSegment(
  layer: RasterLayerData,
  from: { x: number; y: number; pressure?: number },
  to: { x: number; y: number; pressure?: number },
  s: DabStyle,
  carry = 0,
  dirty?: Set<string>,
  pressureCurve = 'linear',
): number {
  const hasP = from.pressure != null || to.pressure != null;
  const p0 = from.pressure ?? to.pressure;
  const p1 = to.pressure ?? from.pressure;
  const len = Math.hypot(to.x - from.x, to.y - from.y);
  let t = carry;
  if (len === 0) {
    const size = hasP ? pressureDiameter(s.size, p0, pressureCurve) : s.size;
    stampDab(layer, from.x, from.y, size === s.size ? s : { ...s, size }, dirty);
    return Math.max(0.5, size * 0.25);
  }
  while (t <= len) {
    const k = t / len;
    const p = hasP ? (p0! + (p1! - p0!) * k) : undefined;
    const size = hasP ? pressureDiameter(s.size, p, pressureCurve) : s.size;
    stampDab(
      layer,
      from.x + (to.x - from.x) * k,
      from.y + (to.y - from.y) * k,
      size === s.size ? s : { ...s, size },
      dirty,
    );
    t += Math.max(0.5, size * 0.25);
  }
  return t - len;
}

/** Pipette : couleur d'un pixel (alpha 0 hors toile ou tuile absente). */
export function samplePixel(layer: RasterLayerData, x: number, y: number): Rgba {
  const px = Math.floor(x), py = Math.floor(y);
  if (px < 0 || py < 0 || px >= layer.width || py >= layer.height) return { r: 0, g: 0, b: 0, a: 0 };
  const t = layer.tiles.get(tileKey(Math.floor(px / TILE), Math.floor(py / TILE)));
  if (!t) return { r: 0, g: 0, b: 0, a: 0 };
  const i = ((py % TILE) * TILE + (px % TILE)) * 4;
  return { r: t[i], g: t[i + 1], b: t[i + 2], a: t[i + 3] };
}

/** Expansion par défaut du pot de peinture, en pixels du document. */
export const DEFAULT_FILL_EXPANSION = 2;

export function normalizeFillExpansion(n?: number): number {
  if (n == null || !Number.isFinite(n)) return DEFAULT_FILL_EXPANSION;
  return Math.max(0, Math.min(5, Math.round(n)));
}

/** Remplissage d'une zone fermée par scanline (pot de peinture pixel).
    Retourne le nombre de pixels modifiés. */
export function floodFill(
  layer: RasterLayerData,
  startX: number,
  startY: number,
  fill: Rgba,
  opacity = 1,
  tolerance = 48,
  dirty?: Set<string>,
  expansion = DEFAULT_FILL_EXPANSION,
): number {
  const sx = Math.floor(startX);
  const sy = Math.floor(startY);
  const w = layer.width;
  const h = layer.height;
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return 0;

  const target = samplePixel(layer, sx, sy);
  const srcA = (fill.a / 255) * Math.max(0, Math.min(1, opacity));
  if (srcA <= 0) return 0;

  // Déjà de la même couleur (opaque) → rien à faire.
  const outAlpha = Math.round(srcA * 255);
  if (
    Math.abs(target.r - fill.r) <= 1 &&
    Math.abs(target.g - fill.g) <= 1 &&
    Math.abs(target.b - fill.b) <= 1 &&
    Math.abs(target.a - outAlpha) <= 1
  ) {
    return 0;
  }

  const matches = (x: number, y: number): boolean => {
    const t = layer.tiles.get(tileKey(Math.floor(x / TILE), Math.floor(y / TILE)));
    if (!t) {
      return target.a <= tolerance;
    }
    const i = ((y % TILE) * TILE + (x % TILE)) * 4;
    const da = Math.abs(t[i + 3] - target.a);
    if (da > tolerance) return false;
    // Si les deux sont quasi transparents, le RGB n'importe pas.
    if (target.a <= tolerance && t[i + 3] <= tolerance) return true;
    return (
      Math.abs(t[i] - target.r) <= tolerance &&
      Math.abs(t[i + 1] - target.g) <= tolerance &&
      Math.abs(t[i + 2] - target.b) <= tolerance
    );
  };

  const visited = new Uint8Array(w * h);
  const stack: number[] = [sx, sy];
  let filled = 0;

  while (stack.length > 0) {
    const y = stack.pop()!;
    let x = stack.pop()!;
    const rowOff = y * w;
    if (visited[rowOff + x] || !matches(x, y)) continue;

    // Recule jusqu'au bord gauche de la ligne contiguë.
    while (x > 0 && !visited[rowOff + x - 1] && matches(x - 1, y)) x--;

    let spanAbove = false;
    let spanBelow = false;
    const ty = Math.floor(y / TILE);
    const ly = y - ty * TILE;

    while (x < w && !visited[rowOff + x] && matches(x, y)) {
      visited[rowOff + x] = 1;
      const tx = Math.floor(x / TILE);
      const tile = getTile(layer, tx, ty, true)!;
      dirty?.add(tileKey(tx, ty));
      const i = (ly * TILE + (x - tx * TILE)) * 4;
      if (srcA >= 0.999) {
        tile[i] = fill.r;
        tile[i + 1] = fill.g;
        tile[i + 2] = fill.b;
        tile[i + 3] = 255;
      } else {
        const dA = tile[i + 3] / 255;
        const outA = srcA + dA * (1 - srcA);
        if (outA > 0) {
          tile[i] = Math.round((fill.r * srcA + tile[i] * dA * (1 - srcA)) / outA);
          tile[i + 1] = Math.round((fill.g * srcA + tile[i + 1] * dA * (1 - srcA)) / outA);
          tile[i + 2] = Math.round((fill.b * srcA + tile[i + 2] * dA * (1 - srcA)) / outA);
          tile[i + 3] = Math.round(outA * 255);
        }
      }
      filled++;

      if (y > 0) {
        const up = !visited[(y - 1) * w + x] && matches(x, y - 1);
        if (!spanAbove && up) { stack.push(x, y - 1); spanAbove = true; }
        else if (spanAbove && !up) spanAbove = false;
      }
      if (y < h - 1) {
        const dn = !visited[(y + 1) * w + x] && matches(x, y + 1);
        if (!spanBelow && dn) { stack.push(x, y + 1); spanBelow = true; }
        else if (spanBelow && !dn) spanBelow = false;
      }
      x++;
    }
  }

  // Expansion limitée aux bords de la zone : le remplissage passe SOUS le
  // contour pour conserver la couleur du trait et supprimer le liseré.
  const grow = Number.isFinite(expansion) ? Math.max(0, Math.min(5, Math.round(expansion))) : 0;
  if (grow > 0 && filled > 0) {
    const transparentTarget = target.a <= tolerance;
    const difference = (p: Rgba): number => {
      if (transparentTarget) return p.a;
      return Math.max(
        Math.abs(p.r - target.r),
        Math.abs(p.g - target.g),
        Math.abs(p.b - target.b),
        Math.abs(p.a - target.a),
      );
    };
    const originalDiff = new Map<number, number>();
    const barriers = new Set<number>();
    const expanded: { x: number; y: number; p: Rgba }[] = [];
    // Frontière initiale de la zone remplie.
    let frontier: number[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        if (visited[idx] !== 1) continue;
        if (
          (x > 0 && visited[idx - 1] === 0) ||
          (x + 1 < w && visited[idx + 1] === 0) ||
          (y > 0 && visited[idx - w] === 0) ||
          (y + 1 < h && visited[idx + w] === 0) ||
          (x > 0 && y > 0 && visited[idx - w - 1] === 0) ||
          (x + 1 < w && y > 0 && visited[idx - w + 1] === 0) ||
          (x > 0 && y + 1 < h && visited[idx + w - 1] === 0) ||
          (x + 1 < w && y + 1 < h && visited[idx + w + 1] === 0)
        ) frontier.push(idx);
      }
    }
    const originalDifference = (idx: number): number => originalDiff.get(idx) ?? 0;
    for (let step = 0; step < grow && frontier.length > 0; step++) {
      const next: number[] = [];
      for (const idx of frontier) {
        const x = idx % w;
        const y = (idx - x) / w;
        const fromExpanded = visited[idx] === 2;
        if (fromExpanded && barriers.has(idx)) continue;
        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            if (ox === 0 && oy === 0) continue;
            const nx = x + ox, ny = y + oy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const ni = ny * w + nx;
            if (visited[ni] !== 0) continue;
            // Ne pas franchir la limite vers l'autre côté d'un contour fin.
            if (matches(nx, ny)) continue;
            const p = samplePixel(layer, nx, ny);
            const d = difference(p);
            if (fromExpanded && d + 8 < originalDifference(idx)) continue;
            visited[ni] = 2;
            originalDiff.set(ni, d);
            expanded.push({ x: nx, y: ny, p });
            if (transparentTarget ? p.a >= 250 : d >= 250) barriers.add(ni);
            next.push(ni);
          }
        }
      }
      frontier = next;
    }

    const saved = new Map<number, Rgba>();
    for (const e of expanded) saved.set(e.y * w + e.x, e.p);

    for (const { x, y, p } of expanded) {
      const tx = Math.floor(x / TILE), ty = Math.floor(y / TILE);
      const tile = getTile(layer, tx, ty, true)!;
      const i = ((y - ty * TILE) * TILE + (x - tx * TILE)) * 4;
      let out: Rgba = p;
      if (p.a < 255) {
        // Destination-over : le contour reste au-dessus du remplissage.
        const dA = p.a / 255;
        const under = srcA * (1 - dA);
        const a = dA + under;
        if (a > 0) {
          out = {
            r: Math.round((p.r * dA + fill.r * under) / a),
            g: Math.round((p.g * dA + fill.g * under) / a),
            b: Math.round((p.b * dA + fill.b * under) / a),
            a: Math.round(a * 255),
          };
        }
      } else if (!transparentTarget) {
        // Contour antialiasé sur fond opaque : remplacer la part de couleur
        // du fond en conservant la part du contour.
        let contour = p;
        let strongest = difference(p);
        for (let oy = -grow; oy <= grow; oy++) {
          for (let ox = -grow; ox <= grow; ox++) {
            const nx = x + ox, ny = y + oy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            if (visited[ny * w + nx] === 1) continue;
            const q = saved.get(ny * w + nx) ?? samplePixel(layer, nx, ny);
            if (q.a < 255) continue;
            const d = difference(q);
            if (d > strongest) { strongest = d; contour = q; }
          }
        }
        const vr = contour.r - target.r, vg = contour.g - target.g, vb = contour.b - target.b;
        const len = vr * vr + vg * vg + vb * vb;
        if (len > 0) {
          const k = Math.max(0, Math.min(1,
            ((p.r - target.r) * vr + (p.g - target.g) * vg + (p.b - target.b) * vb) / len));
          if (k < 1) {
            const mix = (pv: number, tv: number, fv: number) =>
              Math.max(0, Math.min(255, Math.round(pv + (fv - tv) * (1 - k) * srcA)));
            out = {
              r: mix(p.r, target.r, fill.r),
              g: mix(p.g, target.g, fill.g),
              b: mix(p.b, target.b, fill.b),
              a: 255,
            };
          }
        }
      }
      if (out.r !== p.r || out.g !== p.g || out.b !== p.b || out.a !== p.a) {
        tile[i] = out.r;
        tile[i + 1] = out.g;
        tile[i + 2] = out.b;
        tile[i + 3] = out.a;
        dirty?.add(tileKey(tx, ty));
        filled++;
      }
    }
  }
  return filled;
}

/** Compose les tuiles de `src` par-dessus `dst` (Porter-Duff source-over). */
export function compositeRasterLayer(
  dst: RasterLayerData,
  src: RasterLayerData,
  srcOpacity = 1,
  dirty?: Set<string>,
): void {
  const op = Math.max(0, Math.min(1, srcOpacity));
  if (op <= 0) return;
  for (const [k, sTile] of src.tiles) {
    let touched = false;
    let dTile = dst.tiles.get(k);
    for (let i = 0; i < sTile.length; i += 4) {
      const a = (sTile[i + 3] / 255) * op;
      if (a <= 0) continue;
      if (!dTile) {
        dTile = new Uint8ClampedArray(TILE * TILE * 4);
        dst.tiles.set(k, dTile);
      }
      touched = true;
      const dA = dTile[i + 3] / 255;
      const outA = a + dA * (1 - a);
      if (outA <= 0) continue;
      dTile[i] = Math.round((sTile[i] * a + dTile[i] * dA * (1 - a)) / outA);
      dTile[i + 1] = Math.round((sTile[i + 1] * a + dTile[i + 1] * dA * (1 - a)) / outA);
      dTile[i + 2] = Math.round((sTile[i + 2] * a + dTile[i + 2] * dA * (1 - a)) / outA);
      dTile[i + 3] = Math.round(outA * 255);
    }
    if (touched) dirty?.add(k);
  }
}

/** Undo : copie des tuiles AVANT modification (null = tuile absente). */
export type TilePatch = Map<string, Uint8ClampedArray | null>;

export function captureTiles(layer: RasterLayerData, keys: Iterable<string>): TilePatch {
  const p: TilePatch = new Map();
  for (const k of keys) { const t = layer.tiles.get(k); p.set(k, t ? t.slice() : null); }
  return p;
}

/** Applique un patch et renvoie le patch inverse (pour redo). */
export function applyPatch(layer: RasterLayerData, patch: TilePatch): TilePatch {
  const inverse = captureTiles(layer, patch.keys());
  for (const [k, buf] of patch) {
    if (buf) layer.tiles.set(k, buf.slice());
    else layer.tiles.delete(k);
  }
  return inverse;
}

/** Supprime les tuiles entièrement transparentes (après gommage). */
export function pruneEmptyTiles(layer: RasterLayerData, keys?: Iterable<string>): string[] {
  const removed: string[] = [];
  const list = keys ? Array.from(keys) : Array.from(layer.tiles.keys());
  for (const k of list) {
    const t = layer.tiles.get(k);
    if (!t) continue;
    let nonZero = false;
    for (let i = 3; i < t.length; i += 4) {
      if (t[i] !== 0) { nonZero = true; break; }
    }
    if (!nonZero) {
      layer.tiles.delete(k);
      removed.push(k);
    }
  }
  return removed;
}

/** Empreinte hexadécimale déterministe (FNV-1a 64 bits) d'une tuile RGBA.
    Sert à n'envoyer sur Supabase Storage que les tuiles réellement modifiées. */
export function hashTile(rgba: Uint8ClampedArray): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < rgba.length; i++) {
    const v = rgba[i];
    h1 ^= v;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= v + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}
