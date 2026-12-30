import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preserveUnknownFields } from '../preserveUnknown';

const prev = {
  meta: { id: 'c', name: 'A', minVersion: '1.1.0', thumbnail: 'x' },
  layers: [
    { id: 'l1', name: 'L1', strokes: [], blendFuture: 'multiply', images: [{ id: 'i' }] },
    { id: 'l2', name: 'L2', strokes: [] },
  ],
  activeLayerId: 'l1',
  groups: [{ id: 'g' }],
  futur: { a: 1 },
};

test('champs inconnus de la toile, de meta et des calques conservés', () => {
  const next = {
    meta: { id: 'c', name: 'B' },
    layers: [{ id: 'l1', name: 'L1', strokes: [{ id: 's' }] }, { id: 'l2', name: 'L2', strokes: [] }],
    activeLayerId: 'l2',
  };
  const out = preserveUnknownFields(next, prev) as typeof prev;
  assert.deepEqual(out.futur, { a: 1 });
  assert.equal(out.meta.minVersion, '1.1.0');
  assert.equal(out.meta.name, 'B');
  assert.equal(out.layers[0].blendFuture, 'multiply');
  assert.equal(out.activeLayerId, 'l2');
});

test('un champ connu retiré volontairement ne revient pas', () => {
  const next = { meta: { id: 'c', name: 'A' }, layers: [{ id: 'l1', name: 'L1', strokes: [] }], activeLayerId: 'l1' };
  const out = preserveUnknownFields(next, prev) as Record<string, unknown>;
  const layers = out.layers as Record<string, unknown>[];
  assert.equal(layers[0].images, undefined);
  assert.equal(out.groups, undefined);
  assert.equal((out.meta as Record<string, unknown>).thumbnail, undefined);
});

test('calque supprimé : ses champs ne reviennent pas', () => {
  const next = { meta: { id: 'c' }, layers: [{ id: 'l2', strokes: [] }], activeLayerId: 'l2' };
  const out = preserveUnknownFields(next, prev) as { layers: Record<string, unknown>[] };
  assert.equal(out.layers.length, 1);
  assert.equal(out.layers[0].blendFuture, undefined);
});

test('rien de stocké : inchangé', () => {
  const next = { meta: { id: 'c' }, layers: [], activeLayerId: '' };
  assert.equal(preserveUnknownFields(next, null), next);
});
