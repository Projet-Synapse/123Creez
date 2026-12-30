import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TILE, createRasterLayer, parseColor, rgbaToHex,
  stampDab, stampSegment, samplePixel, floodFill,
  compositeRasterLayer, captureTiles, applyPatch, pruneEmptyTiles,
  applyPressureCurve, pressureDiameter, hashTile, tileKey,
} from '../rasterTiles';

test('stampDab et samplePixel : peint un disque rouge et gomme', () => {
  const l = createRasterLayer(512, 512);
  const dirty = new Set<string>();
  stampDab(l, 100, 100, { color: parseColor('#ff0000'), size: 20, opacity: 1, hardness: 1 }, dirty);
  assert.ok(dirty.has('0,0'));
  const px = samplePixel(l, 100, 100);
  assert.equal(px.r, 255);
  assert.equal(px.g, 0);
  assert.equal(px.a, 255);
  assert.equal(rgbaToHex(px), '#ff0000');

  // Gomme au centre
  stampDab(l, 100, 100, { color: parseColor('#000000'), size: 10, opacity: 1, hardness: 1, erase: true }, dirty);
  assert.equal(samplePixel(l, 100, 100).a, 0);
  // Bord extérieur toujours rouge
  assert.equal(samplePixel(l, 107, 100).r, 255);
});

test('stampSegment traverse la frontière de tuile (256 px) et gère la pression', () => {
  const l = createRasterLayer(512, 512);
  const dirty = new Set<string>();
  stampSegment(
    l,
    { x: 240, y: 100, pressure: 0.2 },
    { x: 270, y: 100, pressure: 1.0 },
    { color: parseColor('#00aa00'), size: 20, opacity: 1, hardness: 1 },
    0,
    dirty,
    'linear',
  );
  assert.ok(dirty.has('0,0'));
  assert.ok(dirty.has('1,0'));
  // Fin du trait (pression 1.0, rayon ~10) plus épaisse que le début (pression 0.2, rayon ~3.2)
  assert.equal(samplePixel(l, 240, 107).a, 0);
  assert.ok(samplePixel(l, 270, 107).a > 200);
});

test('applyPressureCurve et pressureDiameter : repli constant sans pression ou flat', () => {
  assert.equal(pressureDiameter(20, undefined, 'linear'), 20);
  assert.equal(pressureDiameter(20, 0.2, 'flat'), 20);
  assert.ok(applyPressureCurve(0.5, 'soft') > applyPressureCurve(0.5, 'linear'));
  assert.ok(applyPressureCurve(0.5, 'hard') < applyPressureCurve(0.5, 'linear'));
});

test('floodFill : remplit uniquement l intérieur d une zone fermée', () => {
  const l = createRasterLayer(100, 100);
  const wall = { color: parseColor('#000000'), size: 4, opacity: 1, hardness: 1, aliased: true };
  // Cadre fermé de (20,20) à (60,60)
  stampSegment(l, { x: 20, y: 20 }, { x: 60, y: 20 }, wall);
  stampSegment(l, { x: 60, y: 20 }, { x: 60, y: 60 }, wall);
  stampSegment(l, { x: 60, y: 60 }, { x: 20, y: 60 }, wall);
  stampSegment(l, { x: 20, y: 60 }, { x: 20, y: 20 }, wall);

  const dirty = new Set<string>();
  const count = floodFill(l, 40, 40, parseColor('#00ccff'), 1, 24, dirty);
  assert.ok(count > 500 && count < 2000, `count=${count}`);
  // Intérieur rempli
  assert.equal(rgbaToHex(samplePixel(l, 40, 40)), '#00ccff');
  // Extérieur intact (transparent)
  assert.equal(samplePixel(l, 5, 5).a, 0);
  assert.equal(samplePixel(l, 80, 80).a, 0);
});

test('compositeRasterLayer, undo/redo patch, pruneEmptyTiles et hashTile', () => {
  const dst = createRasterLayer(300, 300);
  const src = createRasterLayer(300, 300);
  stampDab(src, 10, 10, { color: parseColor('#112233'), size: 6, opacity: 1, hardness: 1 });
  const h1 = hashTile(src.tiles.get(tileKey(0, 0))!);
  const before = captureTiles(dst, ['0,0']);
  compositeRasterLayer(dst, src, 1);
  assert.equal(rgbaToHex(samplePixel(dst, 10, 10)), '#112233');
  assert.equal(hashTile(dst.tiles.get(tileKey(0, 0))!), h1);

  const redo = applyPatch(dst, before);
  assert.equal(samplePixel(dst, 10, 10).a, 0);
  applyPatch(dst, redo);
  assert.equal(rgbaToHex(samplePixel(dst, 10, 10)), '#112233');

  // Effacer complètement -> pruneEmptyTiles retire la tuile
  stampDab(dst, 10, 10, { color: parseColor('#000000'), size: 20, opacity: 1, hardness: 1, erase: true });
  const removed = pruneEmptyTiles(dst);
  assert.deepEqual(removed, ['0,0']);
  assert.equal(dst.tiles.size, 0);
  assert.equal(TILE, 256);
});
