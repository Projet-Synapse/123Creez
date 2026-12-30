import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pivotTranslate, screenToZone, zoneToScreen, zoomAboutAnchor,
  strokeGate, shouldCommitStroke, shouldDeferStroke, sliderValue,
  strokePointerMovePx, secondPointerAction, shouldFlushDeferredCommit, resolveGrantPointers, stabilizePoint,
  STROKE_START_DELAY_MS, STROKE_START_MOVE_PX,
} from '../canvasInput';
import { viewParams, docToScreen } from '../measureMath';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

// Modèle du rendu natif : scale autour du centre (transformOrigin 50 % 50 %).
function nativeRender(px: number, py: number, tx: number, ty: number, s: number, w: number, h: number) {
  return { x: w / 2 + tx + s * (px - w / 2), y: h / 2 + ty + s * (py - h / 2) };
}

test('screenToZone inverse exactement le rendu natif (scale centré), à tout zoom', () => {
  const w = 400, h = 700;
  for (const s of [0.3, 1, 2, 7.5]) {
    for (const [tx, ty] of [[0, 0], [35, -120], [-500, 80]]) {
      const p = { x: 123, y: 456 };
      const scr = nativeRender(p.x, p.y, tx, ty, s, w, h);
      const back = screenToZone(scr.x, scr.y, tx, ty, s, w, h);
      near(back.x, p.x); near(back.y, p.y);
      const again = zoneToScreen(p.x, p.y, tx, ty, s, w, h);
      near(again.x, scr.x); near(again.y, scr.y);
    }
  }
});

test('régression : l\'ancienne formule (origine haut-gauche) décale de (1−S)×centre', () => {
  const w = 400, h = 700, s = 3, p = { x: 50, y: 60 };
  const scr = nativeRender(p.x, p.y, 0, 0, s, w, h);
  const old = { x: scr.x / s, y: scr.y / s };
  assert.ok(Math.abs(old.x - p.x) > 100, 'l\'ancienne formule est bien fausse');
  near(pivotTranslate(0, s, w), (w / 2) * (1 - s));
});

test('zoomAboutAnchor garde le point sous le curseur immobile', () => {
  const w = 800, h = 600;
  const tx = 40, ty = -25, s0 = 1.5, s1 = 2.7, ax = 610, ay = 130;
  const p = screenToZone(ax, ay, tx, ty, s0, w, h);
  const t = zoomAboutAnchor(s0, s1, tx, ty, ax, ay, w, h);
  const scr = nativeRender(p.x, p.y, t.tx, t.ty, s1, w, h);
  near(scr.x, ax); near(scr.y, ay);
});

test('viewParams (outil Mesure) suit le même pivot centré', () => {
  const w = 800, h = 600, docW = 2000, docH = 1000, s = 2.2, tx = 15, ty = 9;
  const v = viewParams(s, tx, ty, w, h, docW, docH);
  const d = { x: 700, y: 300 };
  const zone = { x: v.offX + v.k * d.x, y: v.offY + v.k * d.y };
  const expected = nativeRender(zone.x, zone.y, tx, ty, s, w, h);
  const got = docToScreen(d, v);
  near(got.x, expected.x); near(got.y, expected.y);
});

test('strokeGate : attente, démarrage, annulation au 2e doigt', () => {
  assert.equal(strokeGate({ elapsedMs: 10, maxTouches: 1, defer: true }), 'wait');
  assert.equal(strokeGate({ elapsedMs: STROKE_START_DELAY_MS - 1, maxTouches: 1, defer: true, movedPx: 0 }), 'wait');
  assert.equal(strokeGate({ elapsedMs: STROKE_START_DELAY_MS, maxTouches: 1, defer: true }), 'start');
  assert.equal(strokeGate({ elapsedMs: 10, maxTouches: 2, defer: true }), 'cancel');
  assert.equal(strokeGate({ elapsedMs: 5000, maxTouches: 2, defer: true }), 'cancel');
  // Souris / web : immédiat
  assert.equal(strokeGate({ elapsedMs: 0, maxTouches: 1, defer: false }), 'start');
});

test('strokeGate : un 2e doigt pendant l\'attente annule, même très tard, sans jamais passer par start', () => {
  for (const elapsedMs of [0, 50, STROKE_START_DELAY_MS, 500, 5000]) {
    assert.equal(
      strokeGate({ elapsedMs, maxTouches: 2, defer: true, movedPx: 0 }),
      'cancel',
      `elapsedMs=${elapsedMs}`,
    );
  }
});

test('strokeGate : déplacement net confirme avant la fin du délai ; en dessous du seuil on attend', () => {
  assert.equal(STROKE_START_DELAY_MS, 120);
  assert.equal(STROKE_START_MOVE_PX, 24);
  assert.equal(strokeGate({ elapsedMs: 40, maxTouches: 1, defer: true, movedPx: STROKE_START_MOVE_PX - 1 }), 'wait');
  assert.equal(strokeGate({ elapsedMs: 40, maxTouches: 1, defer: true, movedPx: STROKE_START_MOVE_PX }), 'start');
  // Un 2e doigt l'emporte même si le seuil de déplacement est dépassé
  assert.equal(strokeGate({ elapsedMs: 40, maxTouches: 2, defer: true, movedPx: 80 }), 'cancel');
});

test('strokePointerMovePx mesure la distance écran depuis le départ', () => {
  assert.equal(strokePointerMovePx({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
  assert.equal(strokePointerMovePx({ x: 10, y: 10 }, { x: 10, y: 10 }), 0);
});

test('secondPointerAction : buffer jeté si encore en attente, trait retiré s\'il est déjà confirmé', () => {
  assert.equal(secondPointerAction('pending'), 'discard-pending');
  assert.equal(secondPointerAction('confirmed'), 'cancel-confirmed');
  assert.equal(secondPointerAction('ending'), 'cancel-confirmed');
});

test('shouldFlushDeferredCommit : pas de validation si un 2e pointeur est encore là', () => {
  // Nouveau geste à un doigt, aucun autre pointeur : on peut valider le trait précédent
  assert.equal(shouldFlushDeferredCommit({ touchCount: 1, activePointerCount: 1, newPointerAlreadyTracked: true }), true);
  assert.equal(shouldFlushDeferredCommit({ touchCount: 1, activePointerCount: 0, newPointerAlreadyTracked: false }), true);
  // 2 touches, ou un autre pointeur encore actif : c'est un pinch, on ne valide pas
  assert.equal(shouldFlushDeferredCommit({ touchCount: 2, activePointerCount: 2, newPointerAlreadyTracked: true }), false);
  assert.equal(shouldFlushDeferredCommit({ touchCount: 1, activePointerCount: 2, newPointerAlreadyTracked: false }), false);
  assert.equal(shouldFlushDeferredCommit({ touchCount: 1, activePointerCount: 1, newPointerAlreadyTracked: false }), false);
});

test('shouldCommitStroke : jamais de trait si un 2e doigt est apparu', () => {
  assert.equal(shouldCommitStroke(1), true);
  assert.equal(shouldCommitStroke(2), false);
  assert.equal(shouldCommitStroke(3), false);
});

test('shouldDeferStroke : doigt partout, souris web en immédiat', () => {
  assert.equal(shouldDeferStroke({ platformOS: 'android', touchCount: 1 }), true);
  assert.equal(shouldDeferStroke({ platformOS: 'ios', touchCount: 1 }), true);
  assert.equal(shouldDeferStroke({ platformOS: 'web', touchCount: 1 }), true);
  assert.equal(shouldDeferStroke({ platformOS: 'web', touchCount: 0, pointerType: 'touch' }), true);
  assert.equal(shouldDeferStroke({ platformOS: 'web', touchCount: 0, pointerType: 'pen' }), true);
  assert.equal(shouldDeferStroke({ platformOS: 'web', touchCount: 0, pointerType: 'mouse' }), false);
  assert.equal(shouldDeferStroke({ platformOS: 'web', touchCount: 0 }), false);
});

test('sliderValue borne entre 0 et 1', () => {
  assert.equal(sliderValue(-10, 200), 0);
  assert.equal(sliderValue(100, 200), 0.5);
  assert.equal(sliderValue(999, 200), 1);
  assert.equal(sliderValue(50, 0), 0);
});

test('pinch : le point de la toile sous les doigts reste sous les doigts (zoom + pan)', async () => {
  const { anchorTranslate, screenToZone, zoneToScreen } = await import('../canvasInput');
  const w = 400, h = 700;
  let tx = 30, ty = -12, s = 1.3;
  const mid0 = { x: 120, y: 500 };
  const p = screenToZone(mid0.x, mid0.y, tx, ty, s, w, h);
  for (const [scale, mx, my] of [[2.4, 150, 480], [0.6, 90, 520], [7, 300, 100]] as const) {
    ({ tx, ty } = anchorTranslate(p.x, p.y, mx, my, scale, w, h));
    s = scale;
    const back = zoneToScreen(p.x, p.y, tx, ty, s, w, h);
    assert.ok(Math.abs(back.x - mx) < 1e-9 && Math.abs(back.y - my) < 1e-9);
  }
});

test('resolveGrantPointers : sur le web, un pointeur natif + identifier synthétique compte pour 1', () => {
  // Souris web : onPointerDown a ajouté pointerId=1, PanResponder reçoit identifier=0
  const mouse = resolveGrantPointers({
    platformOS: 'web',
    activePointers: new Set([1]),
    nativePointerId: undefined,
    nativeIdentifier: 0,
  });
  assert.equal(mouse.shouldMutateSet, false);
  assert.equal(mouse.alreadyTracked, true);
  assert.equal(mouse.effectiveActiveCount, 1);
  assert.equal(
    shouldFlushDeferredCommit({
      touchCount: 1,
      activePointerCount: mouse.effectiveActiveCount,
      newPointerAlreadyTracked: mouse.alreadyTracked,
    }),
    true,
  );

  // Doigt web (1 doigt) : pointerId=2, identifier=0
  const touch1 = resolveGrantPointers({
    platformOS: 'web',
    activePointers: new Set([2]),
    nativePointerId: undefined,
    nativeIdentifier: 0,
  });
  assert.equal(touch1.alreadyTracked, true);
  assert.equal(touch1.effectiveActiveCount, 1);
  assert.equal(
    shouldFlushDeferredCommit({
      touchCount: 1,
      activePointerCount: touch1.effectiveActiveCount,
      newPointerAlreadyTracked: touch1.alreadyTracked,
    }),
    true,
  );

  // 2 doigts sur le web : pointerId=2 et 3 déjà actifs -> bloque le trait (pinch/pan)
  const touch2 = resolveGrantPointers({
    platformOS: 'web',
    activePointers: new Set([2, 3]),
    nativePointerId: undefined,
    nativeIdentifier: 1,
  });
  assert.equal(touch2.effectiveActiveCount, 2);
  assert.equal(
    shouldFlushDeferredCommit({
      touchCount: 1,
      activePointerCount: touch2.effectiveActiveCount,
      newPointerAlreadyTracked: touch2.alreadyTracked,
    }),
    false,
  );

  // Natif (Android) : 2e doigt non suivi après release fantôme -> compte pour 2
  const android2 = resolveGrantPointers({
    platformOS: 'android',
    activePointers: new Set([1]),
    nativePointerId: undefined,
    nativeIdentifier: 2,
  });
  assert.equal(android2.shouldMutateSet, true);
  assert.equal(android2.alreadyTracked, false);
  assert.equal(android2.effectiveActiveCount, 2);
  assert.equal(
    shouldFlushDeferredCommit({
      touchCount: 1,
      activePointerCount: android2.effectiveActiveCount,
      newPointerAlreadyTracked: android2.alreadyTracked,
    }),
    false,
  );
});

test('shouldDeferStroke : souris web démarre immédiatement même si touchCount > 0', () => {
  assert.equal(shouldDeferStroke({ platformOS: 'web', touchCount: 1, pointerType: 'mouse' }), false);
  assert.equal(shouldDeferStroke({ platformOS: 'web', touchCount: 1, pointerType: 'touch' }), true);
});

test('stabilizePoint : suit le geste même à 100 % sans s écraser en ligne droite', () => {
  const p0 = { x: 0, y: 0 };
  // À 0 % : point brut exact
  assert.deepEqual(stabilizePoint(p0, { x: 50, y: 80 }, 0, 16), { x: 50, y: 80 });
  // À 100 % : progresse vers la cible (jamais bloqué à 0)
  let cur = p0;
  for (let i = 0; i < 10; i++) {
    cur = stabilizePoint(cur, { x: 100, y: 50 }, 100, 16);
  }
  assert.ok(cur.x > 70 && cur.y > 35, `cur=${JSON.stringify(cur)}`);
});
