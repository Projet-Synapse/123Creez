import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RasterState } from '../rasterState';
import {
  tileStoragePath, dataUrlToBytes, bytesToDataUrl,
  planTileUploads, planTileDownloads, uploadCanvasTiles, downloadCanvasTiles,
  TileStorageAdapter,
} from '../rasterSync';

function makeMockStorage(opts?: { bucketMissing?: boolean }) {
  const store = new Map<string, Uint8Array>();
  let uploadCalls = 0;
  let downloadCalls = 0;
  const adapter: TileStorageAdapter = {
    async upload(path, bytes) {
      uploadCalls++;
      if (opts?.bucketMissing) return { error: { message: 'Bucket not found', statusCode: 404 } };
      store.set(path, bytes.slice());
      return { error: null };
    },
    async download(path) {
      downloadCalls++;
      if (opts?.bucketMissing) return { data: null, error: { message: 'Bucket not found', statusCode: 404 } };
      const b = store.get(path);
      return b ? { data: b.slice(), error: null } : { data: null, error: { message: 'Not found', statusCode: 404 } };
    },
  };
  return { adapter, store, counts: () => ({ uploadCalls, downloadCalls }) };
}

test('dataUrlToBytes / bytesToDataUrl aller-retour exact', () => {
  const raw = new Uint8Array([1, 2, 3, 255, 0, 42]);
  const url = bytesToDataUrl(raw, 'image/png');
  const dec = dataUrlToBytes(url);
  if (!dec) throw new Error('expected decoded dataUrl');
  assert.equal(dec.contentType, 'image/png');
  assert.deepEqual(Array.from(dec.bytes), Array.from(raw));
});

test('uploadCanvasTiles : n envoie que les tuiles modifiées et allège le JSONB', async () => {
  const { adapter, counts } = makeMockStorage();
  const tileA = bytesToDataUrl(new Uint8Array([10, 20, 30, 255]));
  const tileB = bytesToDataUrl(new Uint8Array([40, 50, 60, 255]));
  const canvas: { meta: { id: string }; layers: { id: string; raster: RasterState }[] } = {
    meta: { id: 'c1' },
    layers: [{
      id: 'l1',
      raster: { w: 512, h: 256, tile: 256, tiles: { '0,0': tileA, '1,0': tileB }, hashes: { '0,0': 'hA', '1,0': 'hB' } },
    }],
  };

  // Premier push : 2 tuiles envoyées
  const r1 = await uploadCanvasTiles(adapter, 'user1', canvas);
  assert.equal(r1.uploaded, 2);
  assert.equal(r1.skipped, 0);
  assert.equal(r1.bucketMissing, false);
  // JSONB distant ne contient aucune dataURL mais garde remoteTiles
  assert.deepEqual(r1.dataForRemote.layers[0].raster.tiles, {});
  assert.equal(
    r1.dataForRemote.layers[0].raster.remoteTiles?.['0,0'],
    tileStoragePath('user1', 'c1', 'l1', '0,0', 'hA'),
  );

  // Second push : seule la tuile 1,0 a changé -> 1 seule upload, 1 skipped!
  const tileB2 = bytesToDataUrl(new Uint8Array([99, 88, 77, 255]));
  const canvas2 = {
    meta: { id: 'c1' },
    layers: [{
      id: 'l1',
      raster: {
        ...r1.updatedLocal.layers[0].raster,
        tiles: { '0,0': tileA, '1,0': tileB2 },
        hashes: { '0,0': 'hA', '1,0': 'hB2' },
      },
    }],
  };
  const r2 = await uploadCanvasTiles(adapter, 'user1', canvas2);
  assert.equal(r2.uploaded, 1);
  assert.equal(r2.skipped, 1);
  assert.equal(counts().uploadCalls, 3);

  // Pull sur un autre poste (local vide) : télécharge les 2 tuiles
  const pulled = await downloadCanvasTiles(adapter, r2.dataForRemote, null);
  assert.equal(pulled.downloaded, 2);
  assert.equal(pulled.merged.layers[0].raster.tiles['0,0'], tileA);
  assert.equal(pulled.merged.layers[0].raster.tiles['1,0'], tileB2);

  // Second pull identique : 0 téléchargement !
  const pulled2 = await downloadCanvasTiles(adapter, r2.dataForRemote, pulled.merged);
  assert.equal(pulled2.downloaded, 0);
  assert.equal(counts().downloadCalls, 2);
});

test('bucket absent sur Supabase : dégradation sûre sans perte de tuiles locales', async () => {
  const { adapter } = makeMockStorage({ bucketMissing: true });
  const tileA = bytesToDataUrl(new Uint8Array([1, 2, 3, 255]));
  const canvas = {
    meta: { id: 'c1' },
    layers: [{ id: 'l1', raster: { w: 256, h: 256, tile: 256, tiles: { '0,0': tileA }, hashes: { '0,0': 'hA' } } }],
  };
  const res = await uploadCanvasTiles(adapter, 'user1', canvas);
  assert.equal(res.bucketMissing, true);
  assert.equal(res.uploaded, 0);
  assert.equal(res.updatedLocal.layers[0].raster.tiles['0,0'], tileA);
  assert.deepEqual(res.dataForRemote.layers[0].raster.tiles, {});
  assert.equal(planTileUploads('user1', 'c1', 'l1', canvas.layers[0].raster).uploads.length, 1);
  assert.equal(planTileDownloads(res.dataForRemote.layers[0].raster, canvas.layers[0].raster).length, 0);
});
