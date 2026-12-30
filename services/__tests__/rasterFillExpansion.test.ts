import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TILE, createRasterLayer, parseColor, samplePixel, stampSegment, floodFill,
  type RasterLayerData, type Rgba,
} from '../rasterTiles';
import { createRasterState, applyStrokeToRaster, applyFloodFillToRaster, sampleRasterStatePixel, type TileCodec } from '../rasterState';
import { rasterDisplayBounds, CompositeCache } from '../rasterDisplay';

function outline(l: RasterLayerData) {
  const s = { color: parseColor('#000000'), size: 10, opacity: 1, hardness: 0.85 };
  const p = [{ x: 240.3, y: 240.3 }, { x: 280.4, y: 240.3 }, { x: 280.4, y: 280.6 }, { x: 240.3, y: 280.6 }];
  for (let i = 0; i < p.length; i++) stampSegment(l, p[i], p[(i + 1) % p.length], s);
}

function circle(l: RasterLayerData, cx: number, cy: number, radius: number) {
  const s = { color: parseColor('#000000'), size: 6, opacity: 1, hardness: 0.85 };
  const n = 120;
  for (let i = 0; i <= n; i++) {
    const a = i / n * Math.PI * 2, b = (i + 1) / n * Math.PI * 2;
    if (i === n) break;
    stampSegment(l,
      { x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius },
      { x: cx + Math.cos(b) * radius, y: cy + Math.sin(b) * radius }, s);
  }
}

function set(l: RasterLayerData, x: number, y: number, c: Rgba) {
  const k = Math.floor(x / TILE) + ',' + Math.floor(y / TILE);
  let t = l.tiles.get(k);
  if (!t) { t = new Uint8ClampedArray(TILE * TILE * 4); l.tiles.set(k, t); }
  const i = ((y % TILE) * TILE + x % TILE) * 4;
  t[i] = c.r; t[i + 1] = c.g; t[i + 2] = c.b; t[i + 3] = c.a;
}

test('remplissage : expansion par défaut sous les bords antialiasés, sans déborder', () => {
  const make = () => { const l = createRasterLayer(512, 512); circle(l, 256, 256, 40); return l; };
  const before = make(), plain = make(), expanded = make();
  floodFill(plain, 256, 256, parseColor('#000000'), 1, 48, undefined, 0);
  const dirty = new Set<string>();
  floodFill(expanded, 256, 256, parseColor('#000000'), 1, 48, dirty);

  let oldHoles = 0, newHoles = 0;
  for (let y = 205; y < 308; y++) {
    for (let x = 205; x < 308; x++) {
      const d = Math.hypot(x + 0.5 - 256, y + 0.5 - 256);
      if (d < 40) {
        if (samplePixel(plain, x, y).a < 250) oldHoles++;
        if (samplePixel(expanded, x, y).a < 250) newHoles++;
      }
      if (d > 40.5) {
        assert.deepEqual(samplePixel(expanded, x, y), samplePixel(before, x, y), 'extérieur ' + x + ',' + y);
      }
    }
  }
  assert.ok(oldHoles > 20, 'le remplissage sans expansion laisse un liseré');
  assert.equal(newHoles, 0);
  assert.equal(dirty.size, 4);
});

test('remplissage : le contour coloré est conservé au-dessus de la couleur de remplissage', () => {
  const l = createRasterLayer(60, 60);
  for (let i = 10; i <= 50; i++) {
    for (const [x, y] of [[i, 10], [i, 50], [10, i], [50, i]]) set(l, x, y, { r: 0, g: 0, b: 0, a: 255 });
  }
  for (let i = 11; i < 50; i++) set(l, 11, i, { r: 0, g: 0, b: 0, a: 128 });
  floodFill(l, 30, 30, parseColor('#ff0000'), 1);
  const edge = samplePixel(l, 11, 30);
  assert.equal(edge.a, 255);
  assert.ok(edge.r > 120 && edge.r < 135);
  assert.deepEqual(samplePixel(l, 10, 30), { r: 0, g: 0, b: 0, a: 255 });
  assert.equal(samplePixel(l, 9, 30).a, 0);
  assert.equal(samplePixel(l, 30, 9).a, 0);
});

test('remplissage : expansion sur fond opaque antialiasé', () => {
  const l = createRasterLayer(40, 40);
  for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) {
    let v = 255;
    const onBoxX = x >= 10 && x <= 30, onBoxY = y >= 10 && y <= 30;
    if (onBoxX && onBoxY) {
      if (x === 10 || x === 30 || y === 10 || y === 30) v = 0;
      else if (x === 11 || x === 29 || y === 11 || y === 29) v = 128;
    }
    set(l, x, y, { r: v, g: v, b: v, a: 255 });
  }
  floodFill(l, 20, 20, parseColor('#ff0000'), 1);
  assert.deepEqual(samplePixel(l, 20, 20), { r: 255, g: 0, b: 0, a: 255 });
  const e = samplePixel(l, 11, 20);
  assert.ok(e.r > 120 && e.g < 5 && e.b < 5, JSON.stringify(e));
  assert.deepEqual(samplePixel(l, 10, 20), { r: 0, g: 0, b: 0, a: 255 });
  assert.deepEqual(samplePixel(l, 2, 2), { r: 255, g: 255, b: 255, a: 255 });
});

test('calque sérialisé : expansion active par défaut et désactivable', async () => {
  const mem = new Map<string, Uint8ClampedArray>();
  let n = 0;
  const codec: TileCodec = {
    encode(b) { const k = String(++n); mem.set(k, b.slice()); return k; },
    async decode(k) { return mem.get(k)?.slice() ?? null; },
  };
  let s = createRasterState(512, 512);
  const pts = [{ x: 240.3, y: 240.3 }, { x: 280.4, y: 240.3 }, { x: 280.4, y: 280.6 }, { x: 240.3, y: 280.6 }, { x: 240.3, y: 240.3 }];
  s = await applyStrokeToRaster(s, { points: pts, color: '#000000', size: 10, opacity: 1, tool: 'brush' }, codec);
  const a = await applyFloodFillToRaster(s, 256, 256, '#000000', 1, codec);
  const b = await applyFloodFillToRaster(s, 256, 256, '#000000', 1, codec, 48, 0);
  let da = 0, db = 0;
  for (let y = 241; y < 280; y++) for (let x = 241; x < 280; x++) {
    if ((sampleRasterStatePixel(a, x, y)?.a ?? 0) < 250) da++;
    if ((sampleRasterStatePixel(b, x, y)?.a ?? 0) < 250) db++;
  }
  assert.ok(db > 0);
  assert.ok(da < db, da + ' < ' + db);
  assert.equal(sampleRasterStatePixel(s, 256, 256), null);
});

test('affichage : regroupement des tuiles et recadrage aux limites du document', async () => {
  const raster = { w: 600, h: 300, tile: 256, tiles: { '1,0': 'a', '2,0': 'b', '1,1': 'c', '0,0': '' } };
  const snapshot = JSON.stringify(raster);
  const b = rasterDisplayBounds(raster)!;
  assert.deepEqual([b.x, b.y, b.width, b.height], [256, 0, 344, 300]);
  assert.equal(b.entries.length, 3);
  const cache = new CompositeCache();
  let calls = 0;
  const render = async () => { calls++; return 'combined'; };
  const [x, y] = await Promise.all([cache.get(raster, render), cache.get(raster, render)]);
  assert.deepEqual(x, { url: 'combined', x: 256, y: 0, width: 344, height: 300 });
  assert.deepEqual(x, y);
  assert.equal(calls, 1);
  assert.deepEqual(cache.peek(raster), x);
  assert.equal(JSON.stringify(raster), snapshot);
  const single = await cache.get({ tile: 256, tiles: { '0,0': 'one' } }, render);
  assert.equal(single?.url, 'one');
  assert.equal(calls, 1);
  assert.equal(await cache.get({ tile: 256, tiles: { '0,0': 'x', '1,0': 'y' } }, () => { throw new Error('decode'); }), null);
});

test('contour noir : quatre tuiles et remplissage continu', () => {
  const l = createRasterLayer(512, 512);
  outline(l);
  floodFill(l, 256, 256, parseColor('#000000'), 1);
  for (let y = 250; y < 270; y++) {
    for (const x of [255, 256]) assert.deepEqual(samplePixel(l, x, y), { r: 0, g: 0, b: 0, a: 255 });
  }
});
