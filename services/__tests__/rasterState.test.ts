import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRasterState, applyStrokeToRaster, applyFloodFillToRaster,
  rasterizeStrokesIntoRaster, mergeRasterStates, sampleRasterStatePixel,
  stripRasterTiles, keepLocalRasterTiles, TileCodec,
} from '../rasterState';
import { TILE, rgbaToHex } from '../rasterTiles';

// Codec mémoire sans navigateur pour les tests Node
const mem = new Map<string, Uint8ClampedArray>();
let seq = 0;
const mockCodec: TileCodec = {
  encode(rgba) {
    const id = `mem://tile-${++seq}`;
    mem.set(id, rgba.slice());
    return id;
  },
  async decode(url) {
    return mem.get(url)?.slice() ?? null;
  },
};

test('applyStrokeToRaster : immuable (undo), hash calculé et pipette synchrone', async () => {
  const s0 = createRasterState(512, 512);
  const s1 = await applyStrokeToRaster(s0, {
    points: [{ x: 30, y: 30 }, { x: 80, y: 30 }],
    color: '#ff5500', size: 12, opacity: 1, tool: 'brush',
  }, mockCodec);

  assert.equal(Object.keys(s0.tiles).length, 0);
  assert.equal(Object.keys(s1.tiles).length, 1);
  assert.ok(s1.hashes?.['0,0']);
  const px = sampleRasterStatePixel(s1, 50, 30);
  assert.ok(px && rgbaToHex(px) === '#ff5500');
});

test('rasterizeStrokesIntoRaster : fusionne un calque vectoriel dans un calque pixel', async () => {
  const s0 = createRasterState(300, 300);
  const s1 = await rasterizeStrokesIntoRaster(s0, [
    { points: [{ x: 20, y: 50 }, { x: 100, y: 50 }], color: '#0088ff', size: 10, opacity: 1, tool: 'brush' },
    { points: [{ x: 60, y: 30 }, { x: 60, y: 70 }], color: '#eraser', size: 14, opacity: 1, tool: 'eraser' },
  ], mockCodec);

  const left = sampleRasterStatePixel(s1, 30, 50);
  const mid = sampleRasterStatePixel(s1, 60, 50);
  const right = sampleRasterStatePixel(s1, 90, 50);
  assert.ok(left && rgbaToHex(left) === '#0088ff');
  assert.equal(mid, null);
  assert.ok(right && rgbaToHex(right) === '#0088ff');
});

test('applyFloodFillToRaster et mergeRasterStates', async () => {
  let s = createRasterState(120, 120);
  // Contour fermé
  s = await rasterizeStrokesIntoRaster(s, [
    { points: [{ x: 10, y: 10 }, { x: 50, y: 10 }, { x: 50, y: 50 }, { x: 10, y: 50 }, { x: 10, y: 10 }], color: '#000000', size: 4, opacity: 1, tool: 'pencil' },
  ], mockCodec);
  s = await applyFloodFillToRaster(s, 30, 30, '#22cc44', 1, mockCodec);
  assert.equal(rgbaToHex(sampleRasterStatePixel(s, 30, 30)!), '#22cc44');
  assert.equal(sampleRasterStatePixel(s, 90, 90), null);

  let top = createRasterState(120, 120);
  top = await applyStrokeToRaster(top, {
    points: [{ x: 90, y: 90 }], color: '#aa00ff', size: 10, opacity: 1, tool: 'brush',
  }, mockCodec);
  const merged = await mergeRasterStates(s, top, 1, mockCodec);
  assert.equal(rgbaToHex(sampleRasterStatePixel(merged, 30, 30)!), '#22cc44');
  assert.equal(rgbaToHex(sampleRasterStatePixel(merged, 90, 90)!), '#aa00ff');
  assert.equal(merged.tile, TILE);
});

test('stripRasterTiles et keepLocalRasterTiles préservent les tuiles locales', () => {
  const local = { layers: [{ id: 'l1', raster: { w: 256, h: 256, tile: 256, tiles: { '0,0': 'data:image/png;base64,AAA' }, hashes: { '0,0': 'abc' } } }] };
  const stripped = stripRasterTiles(local);
  assert.deepEqual(stripped.layers[0].raster.tiles, {});
  const restored = keepLocalRasterTiles(stripped, local);
  assert.equal(restored.layers[0].raster.tiles['0,0'], 'data:image/png;base64,AAA');
});
