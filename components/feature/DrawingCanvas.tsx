// Powered by OnSpace.AI
import { LiveStrokeOverlay } from '@/components/feature/LiveStrokeOverlay';
import React, { useCallback, useEffect, useRef, useState, forwardRef, useImperativeHandle, useMemo } from 'react';
import {
  View, StyleSheet, PanResponder, GestureResponderEvent, Platform,
  Modal, TextInput, Pressable, Text,
} from 'react-native';
import Svg, {
  Rect, Line, Circle, Ellipse, Defs, Mask, Polyline, Polygon, G, Path,
} from 'react-native-svg';
import Animated, {
  useAnimatedStyle, useSharedValue,
} from 'react-native-reanimated';
import { captureRef } from 'react-native-view-shot';
import { useCanvas } from '@/hooks/useCanvas';
import { useTheme } from '@/hooks/useTheme';
import { CanvasArt, buildSvgPath } from '@/components/feature/CanvasArt';
import {
  scalePan, scalePinchRatio, scaleZoomStep, pixelViewEligible,
  touchAngle, rotateVec, unrotatePoint, snapAngle, normalizeAngle, ROTATE_DEADZONE_DEG,
} from '@/services/gestureMath';
import { screenToZone, zoomAboutAnchor, anchorTranslate, strokeGate, shouldCommitStroke, shouldDeferStroke, strokePointerMovePx, secondPointerAction, shouldFlushDeferredCommit, resolveGrantPointers, STROKE_START_DELAY_MS, type StrokePhase } from '@/services/canvasInput';
import {
  capturePixelSnapshot, canRenderIncrementally, releasePixelSnapshotCache, disposePixelSnapshot,
  type PixelSnapshot,
} from '@/services/pixelSnapshot';
import type { RasterScene } from '@/services/pixelRaster';
import {
  pixelRebuildDelay, pixelViewVisible, sceneRendersSame, shouldRetryPixelSnapshot, snapshotIsCurrent,
  PIXEL_RETRY_MS, type VersionedSnapshot,
} from '@/services/pixelSnapState';
import PixelatedView from '@/components/feature/PixelatedView';
import { MeasureGraphics, MeasurePanel } from '@/components/feature/MeasureOverlay';
import {
  Measure, MeasureMode, Pt, viewParams, screenToDoc, screenLenToDoc, distance,
  snapToPoints, snapPointToAngle, measureEndpoints, measureToLines,
  setDistanceFromInput, setAngleFromInput, segmentAngleDeg, angleAtVertex,
  HANDLE_HIT_PX, ENDPOINT_SNAP_PX,
} from '@/services/measureMath';

function getStrokeLinecap(tool: string): 'round' | 'square' | 'butt' {
  if (tool === 'pencil') return 'square';
  return 'round';
}

interface Props {
  width: number;
  height: number;
  // Called whenever zoom changes (pinch, wheel, or imperative zoom calls) so
  // the parent screen can show a live percentage / reset button.
  onZoomChange?: (percent: number) => void;
  // Fond transparent de CETTE toile (damier) — prioritaire sur le réglage
  // global canvasBg : une photo importée avec transparence se voit sur un
  // damier même si le fond global est blanc.
  transparentBg?: boolean;
  // Dimensions LOGIQUES de la toile : quand elles changent (nouvelle toile
  // chargée), le canvas s'ajuste tout seul si elle dépasse la zone — sans
  // dépendre d'un appel extérieur par ref (timing de montage non garanti).
  contentSize?: { width: number; height: number };
  // Largeur recouverte à gauche par la barre d'outils posée au-dessus de la
  // toile : l'indicateur d'angle se décale pour rester visible.
  chromeInsetLeft?: number;
}

// Imperative handle exposed via ref so parent screens (e.g. the editor's
// export button) can capture the current canvas as an image, independent
// of any in-progress zoom/pan. Zoom controls let mouse/trackpad users (who
// have no pinch gesture) zoom in and out from toolbar buttons or shortcuts.
export interface DrawingCanvasHandle {
  capture: (format?: 'png' | 'jpg') => Promise<string | null>;
  fitToContent: (contentW: number, contentH: number) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
}

const MIN_ZOOM = 0.3;
const MAX_ZOOM = 10;

const SEL_COLOR = '#4ecdc4';

// ─── Overlays ────────────────────────────────────────────────────────────────
function GridOverlay({ width, height, color }: { width: number; height: number; color: string }) {
  const lines = [];
  const step = 40;
  for (let x = step; x < width; x += step)
    lines.push(<Line key={`v${x}`} x1={x} y1={0} x2={x} y2={height} stroke={color} strokeWidth={0.5} />);
  for (let y = step; y < height; y += step)
    lines.push(<Line key={`h${y}`} x1={0} y1={y} x2={width} y2={y} stroke={color} strokeWidth={0.5} />);
  return <>{lines}</>;
}

function DotsOverlay({ width, height, color }: { width: number; height: number; color: string }) {
  const dots = [];
  const step = 40;
  for (let x = step; x < width; x += step)
    for (let y = step; y < height; y += step)
      dots.push(<Circle key={`d${x}-${y}`} cx={x} cy={y} r={1} fill={color} />);
  return <>{dots}</>;
}

// Checkerboard for transparent background
function CheckerBg({ width, height }: { width: number; height: number }) {
  const size = 12;
  const cells: React.ReactNode[] = [];
  let rowIdx = 0;
  for (let y = 0; y < height; y += size) {
    let colIdx = 0;
    for (let x = 0; x < width; x += size) {
      const dark = (rowIdx + colIdx) % 2 === 0;
      if (dark) {
        cells.push(
          <Rect key={`c${x}-${y}`} x={x} y={y} width={size} height={size} fill="#cccccc" />
        );
      }
      colIdx++;
    }
    rowIdx++;
  }
  return (
    <>
      <Rect x={0} y={0} width={width} height={height} fill="#ffffff" />
      {cells}
    </>
  );
}

// ─── DrawingCanvas ────────────────────────────────────────────────────────────
const DrawingCanvas = forwardRef<DrawingCanvasHandle, Props>(({ width, height, onZoomChange, transparentBg, contentSize, chromeInsetLeft = 0 }, ref) => {
  const {
    layers, currentStroke, liveStrokeRef, subscribeLiveStroke, beginStroke, continueStroke, endStroke, cancelStroke, cancelLasso,
    undo, redo,
    fillLayer, activeTool, activeLayerId, activeColor,
    selection, currentLassoPoints,
    beginLasso, continueLasso, endLasso,
    moveSelection, snapshotHistory, pickLayerAt,
    addShape, addLines, addText, transformLayerImage, eyedropColor, setActiveColor,
  } = useCanvas();
  const { settings, theme } = useTheme();

  // ─── Container layout ref ─────────────────────────────────────────
  const containerRef = useRef<View>(null);
  const containerLayout = useRef<{ x: number; y: number; width: number; height: number } | null>(null);

  // ─── Fresh-ref pattern to avoid stale closures ────────────────────
  const activeToolRef = useRef(activeTool);
  const activeLayerIdRef = useRef(activeLayerId);
  const activeColorRef = useRef(activeColor);
  activeToolRef.current = activeTool;
  activeLayerIdRef.current = activeLayerId;
  activeColorRef.current = activeColor;

  const beginStrokeRef = useRef(beginStroke);
  const cancelStrokeRef = useRef(cancelStroke);
  const continueStrokeRef = useRef(continueStroke);
  const endStrokeRef = useRef(endStroke);
  const fillLayerRef = useRef(fillLayer);
  const beginLassoRef = useRef(beginLasso);
  const cancelLassoRef = useRef(cancelLasso);
  const undoRef = useRef(undo);
  undoRef.current = undo;
  const redoRef = useRef(redo);
  redoRef.current = redo;
  // Tap multi-doigts = gestes d'annulation (style IbisPaint) : 2 doigts =
  // annuler, 3 doigts = rétablir — un TAP (court, sans mouvement du milieu),
  // sinon c'est un pinch/pan et rien ne se déclenche.
  const gestureInfo = useRef({ start: 0, maxTouches: 0, midStart: null as { x: number; y: number } | null, midMoved: 0 });
  const addShapeRef = useRef(addShape);
  addShapeRef.current = addShape;
  const addTextRef = useRef(addText);
  addTextRef.current = addText;
  const transformLayerImageRef = useRef(transformLayerImage);
  transformLayerImageRef.current = transformLayerImage;
  const eyedropColorRef = useRef(eyedropColor);
  eyedropColorRef.current = eyedropColor;
  const setActiveColorRef = useRef(setActiveColor);
  setActiveColorRef.current = setActiveColor;
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // Miroirs à jour pour les handlers figés du PanResponder (créé une fois) :
  // la conversion et le facteur de taille lisent les refs, jamais les props
  // capturées au premier rendu.
  const contentSizeRef = useRef(contentSize);
  contentSizeRef.current = contentSize;
  const zoneRef = useRef({ w: width, h: height });
  zoneRef.current = { w: width, h: height };
  const paintScaleRef = useRef(1);
  paintScaleRef.current = contentSize ? 1 / Math.max(0.0001, Math.min(zoneRef.current.w / contentSize.width, zoneRef.current.h / contentSize.height)) : 1;
  const continueLassoRef = useRef(continueLasso);
  const endLassoRef = useRef(endLasso);
  const moveSelectionRef = useRef(moveSelection);
  const snapshotHistoryRef = useRef(snapshotHistory);
  const selectionRef = useRef(selection);
  const pickLayerAtRef = useRef(pickLayerAt);
  beginStrokeRef.current = beginStroke;
  cancelStrokeRef.current = cancelStroke;
  continueStrokeRef.current = continueStroke;
  endStrokeRef.current = endStroke;
  fillLayerRef.current = fillLayer;
  beginLassoRef.current = beginLasso;
  cancelLassoRef.current = cancelLasso;
  continueLassoRef.current = continueLasso;
  endLassoRef.current = endLasso;
  moveSelectionRef.current = moveSelection;
  snapshotHistoryRef.current = snapshotHistory;
  selectionRef.current = selection;
  pickLayerAtRef.current = pickLayerAt;

  // ─── Zoom & Pan ───────────────────────────────────────────────────
  const scale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  // Rotation de la VUE (degrés) autour du centre de la zone : affichage seul,
  // le dessin et ses coordonnées ne sont jamais tournés.
  const rotation = useSharedValue(0);
  const lastRotation = useRef(0);
  const [rotationDeg, setRotationDeg] = useState(0);
  const rotStartAngle = useRef(0);
  const rotStartView = useRef(0);
  const rotActive = useRef(false);
  const zoneSizeRef = useRef({ w: width, h: height });
  zoneSizeRef.current = { w: width, h: height };
  const applyRotation = useCallback((deg: number) => {
    const a = normalizeAngle(deg);
    rotation.value = a;
    lastRotation.current = a;
    setRotationDeg(Math.round(a));
  }, [rotation]);
  const applyRotationRef = useRef(applyRotation);
  applyRotationRef.current = applyRotation;

  const lastScale = useRef(1);
  const lastTranslateX = useRef(0);
  const lastTranslateY = useRef(0);
  const isPinching = useRef(false);
  const pinchStartDistance = useRef(0);
  const pinchStartScale = useRef(1);
  // Point de la zone (non zoomée) pris sous le milieu des deux doigts au
  // début du pinch : il doit RESTER sous les doigts pendant tout le geste.
  const pinchAnchor = useRef<{ x: number; y: number } | null>(null);
  const panStartX = useRef(0);
  const panStartY = useRef(0);
  const panLastTX = useRef(0);
  const panLastTY = useRef(0);
  const isDrawing = useRef(false);
  // Trait au doigt pas encore commencé (cf. strokeGate) : points en coord. toile,
  // plus le point écran de départ pour le seuil de déplacement. Rien n'est
  // dessiné tant que le geste reste en phase « pending ».
  const pendingStroke = useRef<{ t: number; points: { x: number; y: number }[]; startPage: { x: number; y: number } } | null>(null);
  const strokePhase = useRef<StrokePhase | null>(null);
  const strokeCommittedThisGesture = useRef(false);
  // Pointeurs actifs (web / écran tactile) : un 2e doigt n'apparaît pas
  // toujours dans `touches` du PanResponder.
  const activePointers = useRef(new Set<number>());
  const lastPointerType = useRef<string>('mouse');
  const lastPenPressure = useRef<number | undefined>(undefined);
  const coalescedRef = useRef<Array<{ pageX: number; pageY: number; pressure?: number }>>([]);
  // Commit différé : sur Android, poser le 2e doigt déclenche parfois un
  // `release` du 1er geste *avant* le grant à deux doigts. On attend un
  // court instant pour pouvoir encore jeter le fragment.
  const endStrokeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function clearEndStrokeTimer() {
    if (endStrokeTimer.current) { clearTimeout(endStrokeTimer.current); endStrokeTimer.current = null; }
  }
  function discardInProgressStroke(action: 'discard-pending' | 'cancel-confirmed' = 'discard-pending') {
    const shouldUndo = action === 'cancel-confirmed' && strokeCommittedThisGesture.current;
    clearEndStrokeTimer();
    pendingStroke.current = null;
    strokePhase.current = null;
    clearLongPressRef.current();
    isDrawing.current = false;
    cancelStrokeRef.current();
    cancelLassoRef.current();
    if (shouldUndo) undoRef.current();
    strokeCommittedThisGesture.current = false;
  }
  function scheduleEndStroke() {
    clearEndStrokeTimer();
    strokePhase.current = 'ending';
    endStrokeTimer.current = setTimeout(() => {
      endStrokeTimer.current = null;
      if (!shouldCommitStroke(gestureInfo.current.maxTouches)) {
        cancelStrokeRef.current();
        strokePhase.current = null;
        strokeCommittedThisGesture.current = false;
        endPixelHold(false);
        return;
      }
      endStrokeRef.current();
      strokeCommittedThisGesture.current = true;
      strokePhase.current = null;
      endPixelHold(true);
    }, STROKE_START_DELAY_MS);
  }
  function flushScheduledEndStroke() {
    if (!endStrokeTimer.current) return;
    clearEndStrokeTimer();
    if (shouldCommitStroke(gestureInfo.current.maxTouches)) {
      endStrokeRef.current();
      strokeCommittedThisGesture.current = true;
      strokePhase.current = null;
      endPixelHold(true);
    } else {
      cancelStrokeRef.current();
      strokePhase.current = null;
      strokeCommittedThisGesture.current = false;
      endPixelHold(false);
    }
  }
  // Vue pixélisée au lever du doigt : le trait n'entre dans les calques
  // qu'après STROKE_START_DELAY_MS. D'ici là, l'instantané (sans ce trait)
  // aurait réapparu un instant, puis la vue lisse le temps de le refaire.
  // On garde donc le rendu direct jusqu'à ce que les calques contiennent le
  // trait (ou qu'il soit jeté) ; la version de scène fait le reste.
  const pixelHold = useRef<{ layers: unknown; armed: boolean; fallback: ReturnType<typeof setTimeout> | null } | null>(null);
  function clearPixelHold() {
    const h = pixelHold.current;
    if (h?.fallback) clearTimeout(h.fallback);
    pixelHold.current = null;
  }
  function startPixelHold() {
    clearPixelHold();
    pixelHold.current = { layers: layersRef.current, armed: false, fallback: null };
  }
  function endPixelHold(afterCommit: boolean) {
    const h = pixelHold.current;
    if (!h) return;
    if (afterCommit && layersRef.current === h.layers) {
      // Trait commité mais pas encore rendu : on attend les nouveaux calques
      // (effet sur `layers` plus bas), avec un filet si rien ne change.
      h.armed = true;
      if (!h.fallback) h.fallback = setTimeout(() => endPixelHold(false), PIXEL_HOLD_MAX_MS);
      return;
    }
    clearPixelHold();
    // Un nouveau geste a déjà commencé : c'est lui qui gère l'état.
    if (!isDrawing.current) setPixelGestureRef.current(false);
  }
  const moveLastX = useRef(0);
  const moveLastY = useRef(0);
  const moveSnapshotTaken = useRef(false);

  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;
  // Vue pixélisée : on ne garde en état React que le franchissement du seuil
  // de zoom (booléen) et le fait qu'un geste est en cours — jamais le zoom
  // continu, pour ne pas re-rendre le canevas à chaque mouvement de pinch.
  // Zoom arrondi au pour cent, comme le libellé « NN % » : la vue est nette
  // dès que l'écran affiche 100 % (cf. pixelZoomEligible). Mis à jour en fin
  // de geste seulement : jamais de bascule net / lisse pendant un pinch.
  const [zoomForPixel, setZoomForPixel] = useState(1);
  const notePixelZoom = useCallback((z: number) => {
    if (settingsRef.current.zoomRendering !== 'pixelated') return;
    setZoomForPixel(Math.round(z * 100) / 100);
  }, []);
  const notePixelZoomRef = useRef(notePixelZoom);
  notePixelZoomRef.current = notePixelZoom;
  // Passage en mode « pixélisé » alors qu'on est déjà zoomé : notePixelZoom
  // n'est appelé qu'à la fin d'un geste, donc on relit le zoom courant ici.
  const zoomRenderingMode = settings.zoomRendering;
  useEffect(() => {
    if (zoomRenderingMode === 'pixelated') setZoomForPixel(Math.round(lastScale.current * 100) / 100);
  }, [zoomRenderingMode]);
  const [pixelGesture, setPixelGesture] = useState(false);
  const pixelGestureOnRef = useRef(pixelGesture);
  pixelGestureOnRef.current = pixelGesture;

  // ─── Outil Mesure (surcouche d'affichage, état LOCAL) ─────────────
  // Jamais dans les calques / l'historique / la sauvegarde / l'export ; seule
  // l'action « Tracer » crée de vrais traits (via addLines, annulable).
  const [measure, setMeasureState] = useState<Measure | null>(null);
  const measureRef = useRef<Measure | null>(null);
  const setMeasure = useCallback((m: Measure | null) => { measureRef.current = m; setMeasureState(m); }, []);
  const prevMeasureRef = useRef<Measure | null>(null);
  const [measureMode, setMeasureMode] = useState<MeasureMode>('distance');
  const measureModeRef = useRef(measureMode);
  measureModeRef.current = measureMode;
  const [snap15, setSnap15] = useState(false);
  const [snapEnds, setSnapEnds] = useState(true);
  const snapOptsRef = useRef({ snap15, snapEnds });
  snapOptsRef.current = { snap15, snapEnds };
  const shiftDownRef = useRef(false);
  const altDownRef = useRef(false);
  // ─── Appui long = pipette ─────────────────────────────────────────
  // ~500 ms immobile (tolérance quelques px) avec un outil de tracé : le
  // début de trait est annulé (aucun trait parasite) et la couleur sous le
  // doigt devient la couleur courante. Un 2e doigt ou un mouvement annule.
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressStart = useRef<{ x: number; y: number } | null>(null);
  const longPressFired = useRef(false);
  const [pickFeedback, setPickFeedback] = useState<{ x: number; y: number; color: string | null } | null>(null);
  const pickFeedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearLongPress = useCallback(() => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current);
    longPressTimer.current = null;
    longPressStart.current = null;
  }, []);
  const clearLongPressRef = useRef(clearLongPress);
  clearLongPressRef.current = clearLongPress;
  const showPickFeedback = useCallback((x: number, y: number, color: string | null) => {
    if (pickFeedbackTimer.current) clearTimeout(pickFeedbackTimer.current);
    setPickFeedback({ x, y, color });
    pickFeedbackTimer.current = setTimeout(() => setPickFeedback(null), 900);
  }, []);
  const showPickFeedbackRef = useRef(showPickFeedback);
  showPickFeedbackRef.current = showPickFeedback;
  useEffect(() => () => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current);
    if (pickFeedbackTimer.current) clearTimeout(pickFeedbackTimer.current);
  }, []);
  const measureDragRef = useRef<{ key: 'a' | 'b' | 'v'; before: Measure | null; fresh: boolean } | null>(null);
  const [, setMeasureViewTick] = useState(0);
  const measureRafRef = useRef<number | null>(null);
  const bumpMeasureView = useCallback(() => {
    if (activeToolRef.current !== 'measure' || !measureRef.current) return;
    if (measureRafRef.current !== null) return;
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = null;
      setMeasureViewTick(t => t + 1);
    });
  }, []);
  const bumpMeasureViewRef = useRef(bumpMeasureView);
  bumpMeasureViewRef.current = bumpMeasureView;
  const setPixelGestureRef = useRef(setPixelGesture);

  // Zoom around a given point (in local/canvas-container coordinates) while
  // keeping that point visually fixed — used by both wheel-zoom (anchored at
  // the cursor) and the +/- buttons (anchored at the canvas center).
  const zoomBy = useCallback((factor: number, anchorX: number, anchorY: number) => {
    const oldScale = lastScale.current;
    const newScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, oldScale * factor));
    if (newScale === oldScale) return;
    // Rotation retirée, puis ancrage avec le pivot centré du scale natif.
    const z = zoneSizeRef.current;
    const anchor = unrotatePoint(anchorX, anchorY, z.w, z.h, lastRotation.current);
    const { tx: newTX, ty: newTY } = zoomAboutAnchor(oldScale, newScale, lastTranslateX.current, lastTranslateY.current, anchor.x, anchor.y, z.w, z.h);
    scale.value = newScale;
    translateX.value = newTX;
    translateY.value = newTY;
    lastScale.current = newScale;
    lastTranslateX.current = newTX;
    lastTranslateY.current = newTY;
    onZoomChangeRef.current?.(Math.round(newScale * 100));
    notePixelZoomRef.current(newScale);
    bumpMeasureViewRef.current();
  }, [scale, translateX, translateY]);

  const resetZoomInternal = useCallback(() => {
    scale.value = 1;
    translateX.value = 0;
    translateY.value = 0;
    lastScale.current = 1;
    lastTranslateX.current = 0;
    lastTranslateY.current = 0;
    applyRotationRef.current(0);
    onZoomChangeRef.current?.(100);
    notePixelZoomRef.current(1);
    bumpMeasureViewRef.current();
  }, [scale, translateX, translateY]);

  // Mouse wheel: plain scroll pans the canvas, Ctrl/Cmd+scroll zooms toward
  // the cursor — the same convention used by Figma and most design tools.
  // Touch devices already get pinch-to-zoom via the PanResponder below, so
  // this only matters on web where there is no pinch gesture.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const node = containerRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== 'function') return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = node.getBoundingClientRect?.();
      const localX = rect ? e.clientX - rect.left : width / 2;
      const localY = rect ? e.clientY - rect.top : height / 2;

      if (e.ctrlKey || e.metaKey) {
        const factor = scaleZoomStep(e.deltaY < 0 ? 1.08 : 1 / 1.08, settingsRef.current.zoomSensitivity);
        zoomBy(factor, localX, localY);
        return;
      }

      const wd = rotateVec(e.deltaX, e.deltaY, -lastRotation.current);
      const newTX = lastTranslateX.current - scalePan(wd.x, settingsRef.current.panSensitivity);
      const newTY = lastTranslateY.current - scalePan(wd.y, settingsRef.current.panSensitivity);
      translateX.value = newTX;
      translateY.value = newTY;
      lastTranslateX.current = newTX;
      lastTranslateY.current = newTY;
      bumpMeasureViewRef.current();
    };

    node.addEventListener('wheel', handleWheel, { passive: false });
    return () => node.removeEventListener('wheel', handleWheel);
  }, [width, height, zoomBy, translateX, translateY]);

  // Capture the canvas as a PNG for export/share. Any active zoom/pan is
  // temporarily reset so the export always reflects the full, un-zoomed
  // canvas rather than whatever crop the user happens to be viewing.
  useImperativeHandle(ref, () => ({
    capture: async (format: 'png' | 'jpg' = 'png') => {
      if (!containerRef.current) return null;
      const prevScale = lastScale.current;
      const prevTX = lastTranslateX.current;
      const prevTY = lastTranslateY.current;
      const prevRot = lastRotation.current;
      const needsReset = prevScale !== 1 || prevTX !== 0 || prevTY !== 0 || prevRot !== 0;
      const hideChecker = transparentBg === true && format === 'png';
      // La vue pixélisée n'est qu'un affichage : jamais dans l'export.
      setPixelSuppressed(true);

      if (needsReset) {
        scale.value = 1;
        translateX.value = 0;
        translateY.value = 0;
        rotation.value = 0;
        lastScale.current = 1;
        lastTranslateX.current = 0;
        lastTranslateY.current = 0;
        // Give the animated transform a frame to settle before capturing.
        await new Promise(resolve => setTimeout(resolve, 60));
      }

      // Le damier disparaît le temps de la capture (un re-render suffit).
      if (hideChecker || pixelVisibleRef.current) {
        if (hideChecker) setHideCheckerForCapture(true);
        await new Promise(resolve => setTimeout(resolve, 80));
      }

      try {
        const uri = await captureRef(containerRef, {
          format,
          quality: format === 'jpg' ? 0.92 : 1,
        });
        return uri;
      } catch {
        return null;
      } finally {
        if (hideChecker) setHideCheckerForCapture(false);
        setPixelSuppressed(false);
        if (needsReset) {
          scale.value = prevScale;
          translateX.value = prevTX;
          translateY.value = prevTY;
          rotation.value = prevRot;
          lastScale.current = prevScale;
          lastTranslateX.current = prevTX;
          lastTranslateY.current = prevTY;
        }
      }
    },
    /** « Ajuster » : la toile entière est toujours visible à 100 % (viewBox
        en coordonnées toile) — recale simplement la vue après un zoom. */
    fitToContent: (_contentW: number, _contentH: number) => {
      resetZoomInternal();
    },
    zoomIn: () => zoomBy(1.2, width / 2, height / 2),
    zoomOut: () => zoomBy(1 / 1.2, width / 2, height / 2),
    resetZoom: resetZoomInternal,
  }), [scale, translateX, translateY, zoomBy, resetZoomInternal, width, height, transparentBg]);

  function getDistance(touches: GestureResponderEvent['nativeEvent']['touches']) {
    if (touches.length < 2) return 0;
    const dx = touches[0].pageX - touches[1].pageX;
    const dy = touches[0].pageY - touches[1].pageY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function getMidpointPage(touches: GestureResponderEvent['nativeEvent']['touches']) {
    return {
      x: (touches[0].pageX + touches[1].pageX) / 2,
      y: (touches[0].pageY + touches[1].pageY) / 2,
    };
  }

  // pageX/pageY → point local à la zone, rotation de vue retirée.
  function pageToLocal(pageX: number, pageY: number) {
    const layout = containerLayout.current;
    const rawX = layout ? pageX - layout.x : pageX;
    const rawY = layout ? pageY - layout.y : pageY;
    const zs = zoneSizeRef.current;
    return unrotatePoint(rawX, rawY, zs.w, zs.h, lastRotation.current);
  }

  // Convert pageX/pageY (absolute screen) → coordonnées de la TOILE.
  // Chaîne inverse exacte du rendu :
  //   écran = pan/zoom (T + S×zone) ; zone = offset + k×toile (viewBox
  //   « meet » : k uniforme = min(zone/toile), contenu centré).
  function toCanvasCoords(pageX: number, pageY: number) {
    const layout = containerLayout.current;
    const rawX = layout ? pageX - layout.x : pageX;
    const rawY = layout ? pageY - layout.y : pageY;
    // 0) undo rotation de vue (autour du centre de la zone)
    const zs = zoneSizeRef.current;
    const { x: localX, y: localY } = unrotatePoint(rawX, rawY, zs.w, zs.h, lastRotation.current);
    const zone = zoneRef.current;
    const cs = contentSizeRef.current;
    // 1) undo pan/zoom (transform en px de zone, scale centré sur la zone)
    const { x: vx, y: vy } = screenToZone(localX, localY, lastTranslateX.current, lastTranslateY.current, lastScale.current, zone.w, zone.h);
    // 2) undo viewBox « meet » (k uniforme + centrage)
    if (cs) {
      const k = Math.min(zone.w / cs.width, zone.h / cs.height);
      const offX = (zone.w - cs.width * k) / 2;
      const offY = (zone.h - cs.height * k) / 2;
      return { x: (vx - offX) / k, y: (vy - offY) / k };
    }
    return { x: vx, y: vy };
  }

  // ─── Outil Mesure : gestes à un doigt ─────────────────────────────
  function currentView() {
    const zone = zoneRef.current;
    const cs = contentSizeRef.current ?? { width: zone.w, height: zone.h };
    return viewParams(lastScale.current, lastTranslateX.current, lastTranslateY.current, zone.w, zone.h, cs.width, cs.height);
  }
  function measureLocal(pageX: number, pageY: number): Pt {
    const layout = containerLayout.current;
    const zs = zoneSizeRef.current;
    return unrotatePoint(layout ? pageX - layout.x : pageX, layout ? pageY - layout.y : pageY, zs.w, zs.h, lastRotation.current);
  }
  function measurePlace(key: 'a' | 'b' | 'v', raw: Pt, m: Measure): Pt {
    const view = currentView();
    let p = raw;
    if (snapOptsRef.current.snapEnds) {
      // Accroche aux extrémités de la mesure précédente et aux autres
      // poignées de la mesure courante (enchaîner des segments / polygones).
      const others = measureEndpoints(m).filter(q => q !== m[key]);
      p = snapToPoints(p, [...measureEndpoints(prevMeasureRef.current), ...others], screenLenToDoc(ENDPOINT_SNAP_PX, view));
    }
    if ((snapOptsRef.current.snap15 || shiftDownRef.current) && p === raw) {
      const anchor = m.mode === 'distance' ? (key === 'b' ? m.a : m.b) : (key === 'v' ? null : m.v);
      if (anchor) p = snapPointToAngle(anchor, p);
    }
    return p;
  }
  function measureGrant(pageX: number, pageY: number) {
    const view = currentView();
    const d = screenToDoc(measureLocal(pageX, pageY), view);
    const m = measureRef.current;
    const hit = screenLenToDoc(HANDLE_HIT_PX, view);
    if (m && m.mode === measureModeRef.current) {
      const keys: ('a' | 'b' | 'v')[] = ['b', 'a', 'v'];
      for (const k of keys) {
        const q = m[k];
        if (q && distance(q, d) <= hit) { measureDragRef.current = { key: k, before: m, fresh: false }; return; }
      }
      // Angle : deuxième glisser = second bras depuis le sommet.
      if (m.mode === 'angle' && m.v && !m.b) {
        measureDragRef.current = { key: 'b', before: m, fresh: false };
        setMeasure({ ...m, b: measurePlace('b', d, m) });
        return;
      }
    }
    if (m && measureToLines(m).length > 0) prevMeasureRef.current = m;
    const mode = measureModeRef.current;
    const draft: Measure = mode === 'distance'
      ? { mode: 'distance', a: d, b: d, v: null }
      : { mode: 'angle', v: d, a: d, b: null };
    const start = measurePlace(mode === 'distance' ? 'a' : 'v', d, draft);
    const fresh: Measure = mode === 'distance'
      ? { ...draft, a: start, b: start } : { ...draft, v: start, a: start };
    measureDragRef.current = { key: mode === 'distance' ? 'b' : 'a', before: m, fresh: true };
    setMeasure(fresh);
  }
  function measureMove(pageX: number, pageY: number) {
    const drag = measureDragRef.current;
    const m = measureRef.current;
    if (!drag || !m) return;
    const d = screenToDoc(measureLocal(pageX, pageY), currentView());
    setMeasure({ ...m, [drag.key]: measurePlace(drag.key, d, m) });
  }
  function measureEnd(cancel: boolean) {
    const drag = measureDragRef.current;
    measureDragRef.current = null;
    if (!drag) return;
    const m = measureRef.current;
    const tiny = !!m && m.mode === 'distance' && !!m.b && distance(m.a, m.b) === 0;
    const tinyAngle = !!m && m.mode === 'angle' && !!m.v && drag.fresh && distance(m.v, m.a) === 0;
    if (cancel || (drag.fresh && (tiny || tinyAngle))) setMeasure(drag.before);
  }
  const measureGrantRef = useRef(measureGrant);
  measureGrantRef.current = measureGrant;
  const measureMoveRef = useRef(measureMove);
  measureMoveRef.current = measureMove;
  const measureEndRef = useRef(measureEnd);
  measureEndRef.current = measureEnd;

  const pixelGestureTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function clearPixelGestureTimer() {
    if (pixelGestureTimer.current) { clearTimeout(pixelGestureTimer.current); pixelGestureTimer.current = null; }
  }

  // Passage en pinch/pan (2e doigt) : pendant l'attente le buffer est jeté
  // (rien n'a été dessiné) ; si le trait était déjà confirmé, il est annulé
  // et retiré entièrement — y compris s'il venait d'être commité.
  function startPinch(touches: GestureResponderEvent['nativeEvent']['touches']) {
    const g = gestureInfo.current;
    g.maxTouches = Math.max(g.maxTouches, touches.length);
    if (!g.midStart) g.midStart = getMidpointPage(touches);
    isPinching.current = true;
    // Pinch : rien ne change dans le dessin → la vue pixélisée reste.
    clearPixelGestureTimer();
    clearPixelHold();
    setPixelGestureRef.current(false);
    const phase = strokePhase.current ?? (pendingStroke.current ? 'pending' : (isDrawing.current || strokeCommittedThisGesture.current ? 'confirmed' : null));
    if (phase) discardInProgressStroke(secondPointerAction(phase));
    else discardInProgressStroke('discard-pending');
    measureEndRef.current(true);
    pinchStartDistance.current = getDistance(touches);
    pinchStartScale.current = lastScale.current;
    const mid = getMidpointPage(touches);
    panStartX.current = mid.x;
    panStartY.current = mid.y;
    panLastTX.current = lastTranslateX.current;
    panLastTY.current = lastTranslateY.current;
    {
      const l = pageToLocal(mid.x, mid.y);
      const zone = zoneRef.current;
      pinchAnchor.current = screenToZone(l.x, l.y, lastTranslateX.current, lastTranslateY.current, lastScale.current, zone.w, zone.h);
    }
    rotStartAngle.current = touchAngle(touches[0].pageX, touches[0].pageY, touches[1].pageX, touches[1].pageY);
    rotStartView.current = lastRotation.current;
    rotActive.current = false;
  }
  // Démarre réellement un trait en attente (points mémorisés rejoués).
  function flushPendingStroke() {
    const p = pendingStroke.current;
    pendingStroke.current = null;
    if (!p) return;
    strokePhase.current = 'confirmed';
    beginStrokeRef.current(p.points[0].x, p.points[0].y, paintScaleRef.current, lastPenPressure.current);
    for (let i = 1; i < p.points.length; i++) continueStrokeRef.current(p.points[i].x, p.points[i].y, lastPenPressure.current);
  }

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,

      onPanResponderGrant: (evt) => {
        const touches = evt.nativeEvent.touches;
        // Un vrai nouveau geste à 1 doigt : on valide le trait précédent
        // (commit différé), sauf si un autre pointeur est encore actif
        // (2e doigt après un release Android « fantôme »).
        const nativeEvt = evt.nativeEvent as unknown as { pointerId?: number; identifier?: number | string };
        const rawId = nativeEvt.identifier;
        const parsedId = typeof rawId === 'number' ? rawId : (rawId != null && rawId !== '' && !Number.isNaN(Number(rawId)) ? Number(rawId) : null);
        const grantPtr = resolveGrantPointers({
          platformOS: Platform.OS,
          activePointers: activePointers.current,
          nativePointerId: nativeEvt.pointerId,
          nativeIdentifier: parsedId,
        });
        const { pid, alreadyTracked, effectiveActiveCount, shouldMutateSet } = grantPtr;
        if (touches.length >= 2 || !shouldFlushDeferredCommit({
          touchCount: touches.length,
          activePointerCount: effectiveActiveCount,
          newPointerAlreadyTracked: alreadyTracked,
        })) {
          clearEndStrokeTimer();
          if (shouldMutateSet && pid != null) activePointers.current.add(pid);
        } else {
          flushScheduledEndStroke();
          // Pointeurs périmés (pointerup manqué) : ne garder que celui-ci,
          // sinon le prochain trait seul serait pris pour un multi-touch.
          if (shouldMutateSet && pid != null) activePointers.current = new Set([pid]);
          else if (activePointers.current.size > 1) activePointers.current.clear();
        }
        // Vue pixélisée : on ne repasse au Svg en direct QUE pour un geste qui
        // modifie le dessin (trait, gomme, déplacement…), et seulement une
        // fois sûr que ce n'est pas un pinch (délai > attente du trait).
        // Zoom / pan / rotation gardent l'instantané pixélisé : il
        // suit les mêmes valeurs de transformation que le Svg.
        clearPixelGestureTimer();
        if (settingsRef.current.zoomRendering === 'pixelated' && touches.length < 2
          && !PIXEL_KEEP_TOOLS.has(activeToolRef.current)) {
          pixelGestureTimer.current = setTimeout(() => {
            pixelGestureTimer.current = null;
            if (!isPinching.current && isDrawing.current) setPixelGestureRef.current(true);
          }, PIXEL_LIVE_DELAY_MS);
        }

        if (touches.length >= 2) {
          // Ne pas réinitialiser la phase avant : startPinch doit encore
          // pouvoir jeter le buffer ou retirer le trait déjà confirmé.
          const g = gestureInfo.current;
          g.maxTouches = Math.max(g.maxTouches, touches.length);
          startPinch(touches);
          return;
        }
        if (!shouldFlushDeferredCommit({
          touchCount: touches.length,
          activePointerCount: activePointers.current.size,
          newPointerAlreadyTracked: alreadyTracked,
        })) {
          // 2e doigt après un release « fantôme » : on ne recommence pas un trait.
          gestureInfo.current.maxTouches = Math.max(gestureInfo.current.maxTouches, 2);
          const phase = strokePhase.current ?? (pendingStroke.current ? 'pending' : 'confirmed');
          discardInProgressStroke(secondPointerAction(phase));
          return;
        }

        gestureInfo.current = {
          start: Date.now(),
          maxTouches: touches.length,
          midStart: null,
          midMoved: 0,
        };

        pendingStroke.current = null;
        strokePhase.current = null;
        strokeCommittedThisGesture.current = false;
        isPinching.current = false;
        const { pageX, pageY } = evt.nativeEvent;
        const tool = activeToolRef.current;

        if (tool === 'measure') {
          isDrawing.current = true;
          measureGrantRef.current(pageX, pageY);
          return;
        }

        if (tool === 'eyedropper') {
          const c = toCanvasCoords(pageX, pageY);
          const col = eyedropColorRef.current(c.x, c.y);
          if (col) setActiveColorRef.current(col);
          return;
        }

        if (tool === 'text') {
          const c = toCanvasCoords(pageX, pageY);
          setTextModal({ visible: true, x: c.x, y: c.y, value: '' });
          return;
        }

        if (tool === 'transform') {
          const c = toCanvasCoords(pageX, pageY);
          const layer = (layersRef.current ?? []).find(l => l.id === activeLayerIdRef.current);
          const img = layer?.images?.[0];
          if (!img) return;
          const k = Math.min(zoneRef.current.w / img.width, 1e9);
          const tol = 18 / Math.max(0.0001, Math.min(zoneRef.current.w / (contentSizeRef.current?.width ?? zoneRef.current.w), 1));
          const handleBr = Math.hypot(c.x - (img.x + img.width), c.y - (img.y + img.height));
          const handleTr = Math.hypot(c.x - (img.x + img.width), c.y - img.y);
          if (handleBr <= tol + 8) {
            transformMode.current = { mode: 'resize', startX: c.x, startY: c.y, orig: { x: img.x, y: img.y, w: img.width, h: img.height, angle: img.angle ?? 0 }, snapshotted: false };
            setTransformSel(0);
          } else if (handleTr <= tol + 8) {
            transformMode.current = { mode: 'rotate', startX: c.x, startY: c.y, orig: { x: img.x, y: img.y, w: img.width, h: img.height, angle: img.angle ?? 0 }, snapshotted: false };
            setTransformSel(0);
          } else if (c.x >= img.x - tol && c.x <= img.x + img.width + tol && c.y >= img.y - tol && c.y <= img.y + img.height + tol) {
            transformMode.current = { mode: 'move', startX: c.x, startY: c.y, orig: { x: img.x, y: img.y, w: img.width, h: img.height, angle: img.angle ?? 0 }, snapshotted: false };
            setTransformSel(0);
          } else {
            setTransformSel(null);
            transformMode.current = null;
          }
          return;
        }

        if (tool === 'shape') {
          isDrawing.current = true;
          const c = toCanvasCoords(pageX, pageY);
          shapeStartRef.current = c;
          setShapePreview({ kind: (settingsRef.current.shapeKind ?? 'line') as 'line' | 'rect' | 'ellipse', x: c.x, y: c.y, w: 0, h: 0 });
          return;
        }

        if (tool === 'rectselect') {
          isDrawing.current = true;
          const c = toCanvasCoords(pageX, pageY);
          rectStartRef.current = c;
          beginLassoRef.current(c.x, c.y);
          return;
        }

        if (tool === 'fill') {
          const c = toCanvasCoords(pageX, pageY);
          fillLayerRef.current(activeLayerIdRef.current, activeColorRef.current, c.x, c.y);
          return;
        }

        // Doigt : sélectionne le calque sous le point, ne dessine jamais.
        if (tool === 'pick') {
          const c = toCanvasCoords(pageX, pageY);
          pickLayerAtRef.current(c.x, c.y);
          return;
        }

        if (tool === 'lasso') {
          isDrawing.current = true;
          const c = toCanvasCoords(pageX, pageY);
          beginLassoRef.current(c.x, c.y);
          return;
        }

        if (tool === 'move') {
          isDrawing.current = true;
          moveSnapshotTaken.current = false;
          const c = toCanvasCoords(pageX, pageY);
          moveLastX.current = c.x;
          moveLastY.current = c.y;
          return;
        }

        // Alt+clic (desktop) : pipette immédiate, sans trait.
        if (altDownRef.current) {
          const c = toCanvasCoords(pageX, pageY);
          const col = eyedropColorRef.current(c.x, c.y);
          if (col) setActiveColorRef.current(col);
          const layout = containerLayout.current;
          showPickFeedbackRef.current(layout ? pageX - layout.x : pageX, layout ? pageY - layout.y : pageY, col);
          return;
        }

        isDrawing.current = true;
        const c = toCanvasCoords(pageX, pageY);
        // Au doigt (y compris tactile sur le web / Electron), le trait est
        // bufferisé sans rendu jusqu'à confirmation (délai ou déplacement) :
        // si un 2e doigt arrive, c'était un pinch/pan et rien n'est tracé.
        // Souris : immédiat.
        const ne = evt.nativeEvent as typeof evt.nativeEvent & { pointerType?: string };
        if (shouldDeferStroke({ platformOS: Platform.OS, touchCount: ne.touches?.length ?? 0, pointerType: ne.pointerType ?? lastPointerType.current })) {
          pendingStroke.current = { t: Date.now(), points: [c], startPage: { x: pageX, y: pageY } };
          strokePhase.current = 'pending';
        } else {
          strokePhase.current = 'confirmed';
          beginStrokeRef.current(c.x, c.y, paintScaleRef.current, lastPenPressure.current);
        }
        // Appui long → pipette (outils de tracé uniquement).
        clearLongPressRef.current();
        longPressFired.current = false;
        if (settingsRef.current.longPressEyedropper === false) return;
        longPressStart.current = { x: pageX, y: pageY };
        longPressTimer.current = setTimeout(() => {
          longPressTimer.current = null;
          const st = longPressStart.current;
          if (!st || !isDrawing.current || isPinching.current) return;
          longPressFired.current = true;
          isDrawing.current = false;
          pendingStroke.current = null;
          strokePhase.current = null;
          cancelStrokeRef.current();
          const pc = toCanvasCoords(st.x, st.y);
          const col = eyedropColorRef.current(pc.x, pc.y);
          if (col) setActiveColorRef.current(col);
          const layout = containerLayout.current;
          showPickFeedbackRef.current(layout ? st.x - layout.x : st.x, layout ? st.y - layout.y : st.y, col);
        }, LONG_PRESS_MS);
      },

      // Doigt supplémentaire posé SANS mouvement (ex. tap à deux doigts) :
      // PanResponder ne le signale pas dans Move → on bascule en pinch ici.
      onPanResponderStart: (evt) => {
        const touches = evt.nativeEvent.touches;
        if (touches.length >= 2 && !isPinching.current) startPinch(touches);
      },

      onPanResponderMove: (evt, gs) => {
        const touches = evt.nativeEvent.touches;
        // Certains Android remontent un 2e doigt dans numberActiveTouches
        // avant `touches` : on jette le trait sans attendre.
        if (touches.length < 2 && gs.numberActiveTouches >= 2) {
          gestureInfo.current.maxTouches = Math.max(gestureInfo.current.maxTouches, gs.numberActiveTouches);
          const phase = strokePhase.current ?? (pendingStroke.current ? 'pending' : 'confirmed');
          discardInProgressStroke(secondPointerAction(phase));
          return;
        }

        if (touches.length >= 2) {
          const g = gestureInfo.current;
          g.maxTouches = Math.max(g.maxTouches, touches.length);
          if (g.midStart) {
            const mid = getMidpointPage(touches);
            g.midMoved = Math.max(g.midMoved, Math.hypot(mid.x - g.midStart.x, mid.y - g.midStart.y));
          }
          if (!isPinching.current) startPinch(touches);

          const newDist = getDistance(touches);
          const mid = getMidpointPage(touches);

          if (pinchStartDistance.current > 0) {
            const ratio = scalePinchRatio(newDist / pinchStartDistance.current, settingsRef.current.zoomSensitivity);
            const newScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
              pinchStartScale.current * ratio));
            scale.value = newScale;
            lastScale.current = newScale;
            onZoomChangeRef.current?.(Math.round(newScale * 100));
          }

          // Rotation à deux doigts (désactivable) : zone morte pour qu'un
          // simple pinch ne tourne pas, re-base au démarrage (pas de saut),
          // aimantage près de 0 / 90 / 180 / 270°.
          if (settingsRef.current.rotateTwoFingers ?? true) {
            const ang = touchAngle(touches[0].pageX, touches[0].pageY, touches[1].pageX, touches[1].pageY);
            const d = normalizeAngle(ang - rotStartAngle.current);
            if (!rotActive.current && Math.abs(d) > ROTATE_DEADZONE_DEG) {
              rotActive.current = true;
              rotStartAngle.current = ang;
            } else if (rotActive.current) {
              const a = snapAngle(rotStartView.current + d);
              rotation.value = a;
              lastRotation.current = a;
            }
          }
          // Zoom + panoramique EXACTS : le point de la toile pris sous les
          // doigts au départ est replacé sous le milieu actuel des doigts
          // (rotation de vue retirée, pivot centré du scale natif). Avant,
          // le zoom pivotait autour du centre de la zone et seul le
          // déplacement du milieu était ajouté → la toile « glissait ».
          // Sensibilité du pan ≠ 1 : le milieu « effectif » est amplifié.
          const effX = panStartX.current + scalePan(mid.x - panStartX.current, settingsRef.current.panSensitivity);
          const effY = panStartY.current + scalePan(mid.y - panStartY.current, settingsRef.current.panSensitivity);
          let newTX: number;
          let newTY: number;
          const anchor = pinchAnchor.current;
          if (anchor) {
            const l = pageToLocal(effX, effY);
            const zone = zoneRef.current;
            ({ tx: newTX, ty: newTY } = anchorTranslate(anchor.x, anchor.y, l.x, l.y, lastScale.current, zone.w, zone.h));
          } else {
            const sd = rotateVec(effX - panStartX.current, effY - panStartY.current, -lastRotation.current);
            newTX = panLastTX.current + sd.x;
            newTY = panLastTY.current + sd.y;
          }
          translateX.value = newTX;
          translateY.value = newTY;
          lastTranslateX.current = newTX;
          lastTranslateY.current = newTY;
          bumpMeasureViewRef.current();
          return;
        }

        if (!isDrawing.current) return;
        const { pageX, pageY } = evt.nativeEvent;
        const tool = activeToolRef.current;
        const lp = longPressStart.current;
        if (lp && Math.hypot(pageX - lp.x, pageY - lp.y) > LONG_PRESS_TOLERANCE_PX) clearLongPressRef.current();

        if (tool === 'measure') {
          measureMoveRef.current(pageX, pageY);
          return;
        }

        if (tool === 'rectselect' && rectStartRef.current) {
          // Rectangle de sélection : 4 coins mis à jour en continu.
          const c = toCanvasCoords(pageX, pageY);
          const st = rectStartRef.current;
          continueLassoRef.current(st.x, st.y);
          continueLassoRef.current(c.x, st.y);
          continueLassoRef.current(c.x, c.y);
          continueLassoRef.current(st.x, c.y);
          return;
        }

        if (tool === 'shape' && shapeStartRef.current) {
          const c = toCanvasCoords(pageX, pageY);
          const st = shapeStartRef.current;
          setShapePreview({ kind: shapePreview?.kind ?? 'line', x: st.x, y: st.y, w: c.x - st.x, h: c.y - st.y });
          return;
        }

        if (tool === 'transform' && transformMode.current) {
          const tm = transformMode.current;
          const c = toCanvasCoords(pageX, pageY);
          const active = layersRef.current?.find(l => l.id === activeLayerIdRef.current);
          const img = active?.images?.[0];
          if (!img) return;
          if (!tm.snapshotted) {
            snapshotHistoryRef.current();
            tm.snapshotted = true;
          }
          if (tm.mode === 'move') {
            transformLayerImageRef.current(activeLayerIdRef.current, 0, {
              x: tm.orig.x + (c.x - tm.startX),
              y: tm.orig.y + (c.y - tm.startY),
            });
          } else if (tm.mode === 'resize') {
            transformLayerImageRef.current(activeLayerIdRef.current, 0, {
              width: Math.max(24, tm.orig.w + (c.x - tm.startX)),
              height: Math.max(24, tm.orig.h + (c.y - tm.startY)),
            });
          } else {
            const cx = tm.orig.x + tm.orig.w / 2;
            const cy = tm.orig.y + tm.orig.h / 2;
            const a0 = Math.atan2(tm.startY - cy, tm.startX - cx);
            const a1 = Math.atan2(c.y - cy, c.x - cx);
            const deg = (a1 - a0) * 180 / Math.PI;
            transformLayerImageRef.current(activeLayerIdRef.current, 0, {
              angle: Math.round(((tm.orig.angle + deg) % 360 + 540) % 360 - 180),
            });
          }
          return;
        }

        if (tool === 'fill' || tool === 'pick') return;

        if (tool === 'lasso') {
          const c = toCanvasCoords(pageX, pageY);
          continueLassoRef.current(c.x, c.y);
          return;
        }

        if (tool === 'move') {
          const c = toCanvasCoords(pageX, pageY);
          const ddx = c.x - moveLastX.current;
          const ddy = c.y - moveLastY.current;
          // One history snapshot per drag gesture, taken on the first actual
          // movement — and only for the whole-layer move path: a floating
          // lasso selection doesn't mutate strokes during the drag (the cut
          // is snapshotted once at commit time instead).
          if ((ddx !== 0 || ddy !== 0) && !moveSnapshotTaken.current && !selectionRef.current) {
            snapshotHistoryRef.current();
          }
          if ((ddx !== 0 || ddy !== 0)) {
            moveSnapshotTaken.current = true;
          }
          moveSelectionRef.current(ddx, ddy);
          moveLastX.current = c.x;
          moveLastY.current = c.y;
          return;
        }

        const c = toCanvasCoords(pageX, pageY);
        const pend = pendingStroke.current;
        if (pend) {
          pend.points.push(c);
          const movedPx = strokePointerMovePx(pend.startPage, { x: pageX, y: pageY });
          const gate = strokeGate({ elapsedMs: Date.now() - pend.t, maxTouches: gestureInfo.current.maxTouches, defer: true, movedPx });
          if (gate === 'start') flushPendingStroke();
          else if (gate === 'cancel') { pendingStroke.current = null; strokePhase.current = null; }
          return;
        }
        if (coalescedRef.current.length > 0) {
          const batch = coalescedRef.current;
          coalescedRef.current = [];
          for (const cp of batch) {
            const cc = toCanvasCoords(cp.pageX, cp.pageY);
            continueStrokeRef.current(cc.x, cc.y, cp.pressure);
          }
        } else {
          continueStrokeRef.current(c.x, c.y, lastPenPressure.current);
        }
      },

      onPanResponderRelease: (evt) => {
        clearPixelGestureTimer();
        const pixelWasLive = pixelGestureOnRef.current;
        setPixelGestureRef.current(false);
        if (rotActive.current) { rotActive.current = false; applyRotationRef.current(lastRotation.current); }
        clearLongPressRef.current();
        if (longPressFired.current) { longPressFired.current = false; isDrawing.current = false; return; }
        notePixelZoomRef.current(lastScale.current);
        // Tap multi-doigts (court, immobile) : 2 doigts annulent, 3 rétablissent.
        const g = gestureInfo.current;
        const dur = Date.now() - g.start;
        const isMultiTap = g.maxTouches >= 2 && dur < 350 && g.midMoved < 12;
        if (isPinching.current) {
          isPinching.current = false;
          if (isMultiTap) {
            if (g.maxTouches === 2 && settingsRef.current.undoTwoFingerTap) undoRef.current();
            if (g.maxTouches >= 3 && settingsRef.current.redoThreeFingerTap) redoRef.current();
          }
          return;
        }
        isDrawing.current = false;
        const tool = activeToolRef.current;
        if (tool === 'measure') {
          measureEndRef.current(false);
          return;
        }
        if (tool === 'lasso') {
          endLassoRef.current();
          return;
        }
        if (tool === 'rectselect') {
          // Le pipeline lasso (points en rectangle) se termine pareil.
          endLassoRef.current();
          rectStartRef.current = null;
          return;
        }
        if (tool === 'shape') {
          const p = shapePreview;
          const st = shapeStartRef.current;
          if (p && st) {
            const kind = (settingsRef.current.shapeKind ?? 'line') as 'line' | 'rect' | 'ellipse';
            if (Math.abs(p.w) > 2 || Math.abs(p.h) > 2) {
              addShapeRef.current(kind, kind === 'line' ? p.x : Math.min(p.x, p.x + p.w), kind === 'line' ? p.y : Math.min(p.y, p.y + p.h), p.w, p.h);
            }
          }
          setShapePreview(null);
          shapeStartRef.current = null;
          return;
        }
        if (tool === 'transform') {
          transformMode.current = null;
          return;
        }
        if (tool !== 'fill' && tool !== 'move') {
          // Un geste qui a vu 2 doigts ne laisse JAMAIS de trait (points noirs).
          if (!shouldCommitStroke(g.maxTouches)) {
            const phase = strokePhase.current ?? (pendingStroke.current ? 'pending' : 'confirmed');
            discardInProgressStroke(secondPointerAction(phase));
            return;
          }
          // Tap bref à un doigt : le point voulu est tracé.
          if (pendingStroke.current) flushPendingStroke();
          else if (evt?.nativeEvent?.pageX != null && evt?.nativeEvent?.pageY != null) {
            const relPt = toCanvasCoords(evt.nativeEvent.pageX, evt.nativeEvent.pageY);
            continueStrokeRef.current(relPt.x, relPt.y, lastPenPressure.current);
          }
          // Commit différé : un release Android « fantôme » (2e doigt qui
          // arrive) peut encore annuler ce fragment via startPinch.
          scheduleEndStroke();
          // Rendu direct maintenu jusqu'au commit (pas d'instantané périmé).
          if (pixelWasLive) { startPixelHold(); setPixelGestureRef.current(true); }
        }
      },

      onPanResponderTerminate: () => {
        clearPixelGestureTimer();
        clearPixelHold();
        setPixelGestureRef.current(false);
        if (rotActive.current) { rotActive.current = false; applyRotationRef.current(lastRotation.current); }
        clearLongPressRef.current();
        longPressFired.current = false;
        notePixelZoomRef.current(lastScale.current);
        isPinching.current = false;
        isDrawing.current = false;
        measureEndRef.current(true);
        if (activeToolRef.current === 'measure') return;
        // Geste interrompu : un trait en attente ou multi-doigts est jeté.
        if (pendingStroke.current || !shouldCommitStroke(gestureInfo.current.maxTouches)) {
          const phase = strokePhase.current ?? (pendingStroke.current ? 'pending' : 'confirmed');
          discardInProgressStroke(secondPointerAction(phase));
          return;
        }
        clearEndStrokeTimer();
        endStrokeRef.current();
        endLassoRef.current();
      },
    })
  ).current;

  const rotationStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));
  // Même rotation pour la surcouche Mesure (sortie de la vue tournée avec la
  // vue pixélisée, pour rester AU-DESSUS d'elle).
  const measureRotationStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  // Nouvelle toile chargée : vue remise à 100 % — avec le viewBox en
  // coordonnées toile, 100 %montre TOUJOURS la toile entière, quelle que
  // soit la taille de l'écran (fini la toile coupée sur mobile).
  const fittedKey = useRef('');
  useEffect(() => {
    if (!contentSize || width <= 0 || height <= 0) return;
    const key = `${contentSize.width}x${contentSize.height}`;
    if (fittedKey.current === key) return;
    fittedKey.current = key;
    resetZoomInternal();
  }, [contentSize, width, height, resetZoomInternal]);

  // Canvas background based on settings, overridden by the per-canvas
  // transparent flag (a transparent import shows the checker even when the
  // global background is white).
  const canvasBg = settings.canvasBg;
  const isTransparent = transparentBg === true || canvasBg === 'transparent';
  // Pendant une capture (export), le damier est masqué : le PNG garde une
  // transparence réelle au lieu de figer la représentation à l'écran.
  const [hideCheckerForCapture, setHideCheckerForCapture] = useState(false);
  const [pixelSuppressed, setPixelSuppressed] = useState(false);
  const pixelVisibleRef = useRef(false);
  // Outil Formes : fantôme de la forme en cours de tracé (coords toile).
  const [shapePreview, setShapePreview] = useState<{ kind: 'line' | 'rect' | 'ellipse'; x: number; y: number; w: number; h: number } | null>(null);
  const shapeStartRef = useRef<{ x: number; y: number } | null>(null);
  // Outil Rect : départ du rectangle de sélection.
  const rectStartRef = useRef<{ x: number; y: number } | null>(null);
  // Outil Texte : modale de saisie à la position du tap.
  const [textModal, setTextModal] = useState<{ visible: boolean; x: number; y: number; value: string }>({ visible: false, x: 0, y: 0, value: '' });
  // Outil Transformer : image du calque actif sélectionnée + mode de poignée.
  const [transformSel, setTransformSel] = useState<number | null>(null);
  const transformMode = useRef<{ mode: 'move' | 'resize' | 'rotate'; startX: number; startY: number; orig: { x: number; y: number; w: number; h: number; angle: number }; snapshotted: boolean } | null>(null);
  const bgColor = canvasBg === 'black' ? '#000000' : '#ffffff';
  const overlayColor = canvasBg === 'black' ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)';
  const showGrid = settings.showGrid || canvasBg === 'grid';
  const showDots = canvasBg === 'dots';

  // Current stroke eraser indicator
  const currentEraserStroke = currentStroke && currentStroke.tool === 'eraser';

  // ─── Floating selection rendering ─────────────────────────────────
  // While a lasso selection is being dragged, the active layer is painted
  // twice: once masked to the OUTSIDE of the polygon (stays in place) and
  // once translated, masked to the INSIDE. Fills are never part of the move
  // — the canvas background stays put. Committing the selection splits the
  // strokes for real (CanvasContext.commitSelection).
  const selPolygonPoints = selection
    ? selection.points.map(p => `${p.x + selection.offset.x},${p.y + selection.offset.y}`).join(' ')
    : '';
  const basePolygonPoints = selection
    ? selection.points.map(p => `${p.x},${p.y}`).join(' ')
    : '';
  const selMaskBase = `sel-mask-${width}x${height}`;
  const activeLayers = layers.filter(l => l.id === activeLayerId);
  const floating = !!selection && (selection.offset.x !== 0 || selection.offset.y !== 0);

  // ─── Vue pixélisée (affichage seul) ───────────────────────────────
  // Un instantané raster de la toile, à raison d'un pixel par pixel de
  // document, est agrandi sans lissage par-dessus le Svg quand le zoom
  // dépasse le seuil. Pendant un geste (tracé, pinch…) on revient au Svg en
  // direct.
  const svgWrapRef = useRef<View>(null);
  const [pixelSnap, setPixelSnap] = useState<VersionedSnapshot<PixelSnapshot> | null>(null);
  const docW = contentSize?.width ?? width;
  const docH = contentSize?.height ?? height;
  const pixelMode = settings.zoomRendering ?? 'smooth';
  const pixelEligible = pixelViewEligible(pixelMode, zoomForPixel, docW, docH) && width > 0 && height > 0;
  // Description de la toile pour l'instantané natif (redessinée par Skia à
  // docW × docH px, cf. services/pixelSnapshot.ts) : mêmes éléments, dans
  // le même ordre que le Svg ci-dessous. L'objet n'est recréé que si le
  // RENDU peut changer : c'est la « version » de l'instantané. La couleur
  // et l'outil actifs n'y entrent que pour les poignées de Transformer.
  const transformImg = activeTool === 'transform' && transformSel === 0
    ? layers.find(l => l.id === activeLayerId)?.images?.[0]
    : undefined;
  const fitK = Math.max(0.0001, Math.min(width / docW, height / docH));
  const lineK = Math.max(0.0001, Math.min(width / docW, 1));
  const sceneBg: RasterScene['background'] = transparentBg === true
    ? (hideCheckerForCapture ? { kind: 'none' } : { kind: 'checker' })
    : (isTransparent ? { kind: 'checker' } : { kind: 'color', color: bgColor });
  const sceneBgKey = sceneBg.kind === 'color' ? `color:${sceneBg.color}` : sceneBg.kind;
  const sceneGrid = showGrid ? overlayColor : null;
  const sceneDots = showDots ? overlayColor : null;
  const selFloating = !!selection && (selection.offset.x !== 0 || selection.offset.y !== 0);
  // Calque actif : ne compte que pour une sélection déplacée. Couleur et
  // taille de zone : seulement pour les poignées de Transformer.
  const sceneActiveLayer = selFloating ? activeLayerId : null;
  const sceneHandleColor = transformImg ? activeColor : null;
  const sceneFitK = transformImg ? fitK : 0;
  const sceneLineK = transformImg ? lineK : 0;
  const pixelScene = useMemo<RasterScene>(() => ({
    docW, docH,
    background: sceneBg,
    grid: sceneGrid,
    dots: sceneDots,
    layers,
    activeLayerId,
    selection: selection ? { points: selection.points, offset: selection.offset } : null,
    transformBox: transformImg
      ? { x: transformImg.x, y: transformImg.y, w: transformImg.width, h: transformImg.height, color: activeColor, strokeWidth: 2 / lineK, handleR: 14 / fitK }
      : null,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [
    docW, docH, sceneBgKey, sceneGrid, sceneDots, layers, selection,
    sceneActiveLayer, transformImg, sceneHandleColor, sceneFitK, sceneLineK,
  ]);
  // Dernière image affichée : jamais libérée tant qu'elle sert.
  const shownImageRef = useRef<PixelSnapshot | null>(null);
  shownImageRef.current = pixelSnap?.image ?? null;
  // Image remplacée : libérée un peu plus tard (le rendu Skia de l'écran
  // peut encore la référencer pendant une image).
  useEffect(() => {
    const img = pixelSnap?.image;
    return () => {
      if (!img) return;
      setTimeout(() => { if (shownImageRef.current !== img) disposePixelSnapshot(img); }, PIXEL_DISPOSE_DELAY_MS);
    };
  }, [pixelSnap]);
  // Écart entre deux changements de scène : debounce des changements en
  // rafale (curseur d'opacité de calque, roue des couleurs…).
  const sceneChangedAt = useRef<number | null>(null);
  const sceneGap = useRef<number | null>(null);
  useEffect(() => {
    const now = Date.now();
    sceneGap.current = sceneChangedAt.current === null ? null : now - sceneChangedAt.current;
    sceneChangedAt.current = now;
  }, [pixelScene]);
  // Échecs de l'instantané : quelques nouveaux essais, puis vue lisse.
  const [pixelRetryTick, setPixelRetryTick] = useState(0);
  const pixelFailures = useRef<{ scene: RasterScene | null; count: number }>({ scene: null, count: 0 });
  const pixelRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!pixelEligible || pixelGesture || pixelSuppressed) return;
    if (snapshotIsCurrent(pixelSnap, pixelScene)) return;
    const scene = pixelScene;
    // Même rendu (calque renommé, calque actif changé…) : l'image est reprise.
    if (pixelSnap && sceneRendersSame(pixelSnap.scene, scene)) {
      setPixelSnap({ image: pixelSnap.image, scene });
      return;
    }
    let cancelled = false;
    const onFail = () => {
      const f = pixelFailures.current;
      if (f.scene !== scene) { f.scene = scene; f.count = 0; }
      f.count += 1;
      if (!shouldRetryPixelSnapshot(f.count)) return;
      if (pixelRetryTimer.current) clearTimeout(pixelRetryTimer.current);
      pixelRetryTimer.current = setTimeout(() => {
        pixelRetryTimer.current = null;
        setPixelRetryTick(n => n + 1);
      }, PIXEL_RETRY_MS);
    };
    const delay = pixelRebuildDelay(sceneGap.current, canRenderIncrementally(scene));
    const t = setTimeout(async () => {
      try {
        // Natif : un trait ajouté est dessiné sur le raster gardé, sinon la
        // toile est redessinée par Skia à docW × docH px (photos en plus
        // proche voisin). Web : le Svg à docW × docH, sans lissage.
        const image = await capturePixelSnapshot({ node: svgWrapRef.current, scene });
        if (cancelled) { if (image) disposePixelSnapshot(image); return; }
        if (!image) { onFail(); return; }
        pixelFailures.current = { scene: null, count: 0 };
        setPixelSnap({ image, scene });
      } catch {
        // Échec : vue lisse, et un nouvel essai un peu plus tard.
        if (!cancelled) onFail();
      }
    }, delay);
    return () => { cancelled = true; clearTimeout(t); };
  }, [pixelEligible, pixelGesture, pixelSuppressed, pixelSnap, pixelScene, pixelRetryTick]);
  // Mode remis sur « lisse » ou zoom repassé sous le seuil : la mémoire de
  // l'instantané (image et surface gardée) est libérée.
  useEffect(() => {
    if (pixelEligible) return;
    setPixelSnap(null);
    releasePixelSnapshotCache();
  }, [pixelEligible]);
  useEffect(() => () => {
    if (pixelRetryTimer.current) clearTimeout(pixelRetryTimer.current);
    clearPixelHold();
    releasePixelSnapshotCache();
  }, []);
  // Lever du doigt : les calques contiennent maintenant le trait → la vue
  // pixélisée peut revenir (dès que son instantané est à jour).
  useEffect(() => {
    const h = pixelHold.current;
    if (h?.armed && layers !== h.layers) endPixelHold(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layers]);
  // Shift (desktop) = magnétisme 15° temporaire.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const on = (e: KeyboardEvent) => { shiftDownRef.current = e.shiftKey; altDownRef.current = e.altKey; };
    const prevOverscroll = typeof document !== 'undefined' ? document.documentElement.style.overscrollBehavior : '';
    if (typeof document !== 'undefined') document.documentElement.style.overscrollBehavior = 'none';
    const onPtrEnd = (e: PointerEvent) => { activePointers.current.delete(e.pointerId); };
    window.addEventListener('keydown', on);
    window.addEventListener('keyup', on);
    window.addEventListener('pointerup', onPtrEnd);
    window.addEventListener('pointercancel', onPtrEnd);
    return () => {
      window.removeEventListener('keydown', on);
      window.removeEventListener('keyup', on);
      window.removeEventListener('pointerup', onPtrEnd);
      window.removeEventListener('pointercancel', onPtrEnd);
      if (typeof document !== 'undefined') document.documentElement.style.overscrollBehavior = prevOverscroll;
    };
  }, []);
  // Changer de mode (distance/angle) repart d'une mesure vierge.
  const changeMeasureMode = useCallback((m: MeasureMode) => {
    if (m === measureModeRef.current) return;
    if (measureRef.current && measureToLines(measureRef.current).length > 0) prevMeasureRef.current = measureRef.current;
    setMeasure(null);
    setMeasureMode(m);
  }, [setMeasure]);
  const measureTrace = useCallback(() => {
    const m = measureRef.current;
    const lines = measureToLines(m);
    if (lines.length === 0) return;
    addLines(lines.map(l => ({ x: l.from.x, y: l.from.y, w: l.to.x - l.from.x, h: l.to.y - l.from.y })));
    // La mesure tracée devient la « précédente » : le prochain segment
    // s'accroche à ses extrémités (polygones).
    prevMeasureRef.current = m;
    setMeasure(null);
  }, [addLines, setMeasure]);
  const measureClear = useCallback(() => { prevMeasureRef.current = null; setMeasure(null); }, [setMeasure]);
  const measureLen = useCallback((n: number) => {
    const m = measureRef.current;
    if (!m || !m.b) return;
    if (m.mode === 'distance') setMeasure(setDistanceFromInput(m, n, segmentAngleDeg(m.a, m.b)));
    else if (m.v) setMeasure(setAngleFromInput(m, angleAtVertex(m.a, m.v, m.b), n));
  }, [setMeasure]);
  const measureDeg = useCallback((n: number) => {
    const m = measureRef.current;
    if (!m || !m.b) return;
    if (m.mode === 'distance') setMeasure(setDistanceFromInput(m, distance(m.a, m.b), n));
    else setMeasure(setAngleFromInput(m, n));
  }, [setMeasure]);

  const showPixel = pixelViewVisible({
    eligible: pixelEligible, gesture: pixelGesture, suppressed: pixelSuppressed, snap: pixelSnap, scene: pixelScene,
  });
  pixelVisibleRef.current = showPixel;

  if (width <= 0 || height <= 0) return null;

  // Coordonnées LOGIQUES = la toile (meta). Le viewBox du Svg mappe la toile
  // entière dans la zone écran : sur mobile, une toile plus grande que
  // l'écran est visible en entier et le dessin reste fidèle à l'export.
  const contentW = contentSize?.width ?? width;
  const contentH = contentSize?.height ?? height;

  return (
    <View
      ref={containerRef}
      style={[styles.container, { width, height }, Platform.OS === 'web' ? ({ touchAction: 'none', overscrollBehavior: 'none' } as never) : null]}
      onLayout={() => {
        containerRef.current?.measure((_x, _y, w, h, pageX, pageY) => {
          containerLayout.current = { x: pageX, y: pageY, width: w, height: h };
        });
      }}
      onPointerDown={(e) => {
        const ne = e.nativeEvent as unknown as { pointerId: number; pointerType?: string; pressure?: number };
        lastPointerType.current = ne.pointerType ?? 'mouse';
        lastPenPressure.current = ne.pointerType === 'pen' && typeof ne.pressure === 'number' && ne.pressure > 0 ? ne.pressure : undefined;
        activePointers.current.add(ne.pointerId);
        coalescedRef.current = [];
        if (Platform.OS === 'web') {
          try {
            const el = e.currentTarget as unknown as { setPointerCapture?: (id: number) => void };
            el?.setPointerCapture?.(ne.pointerId);
          } catch { /* ignore */ }
        }
        if (activePointers.current.size >= 2) {
          gestureInfo.current.maxTouches = Math.max(gestureInfo.current.maxTouches, activePointers.current.size);
          discardInProgressStroke();
        }
      }}
      onPointerMove={(e) => {
        const ne = e.nativeEvent as unknown as {
          pointerType?: string; pressure?: number; buttons?: number;
          getCoalescedEvents?: () => Array<{ pageX: number; pageY: number; pointerType?: string; pressure?: number }>;
        };
        if (ne.pointerType === 'pen' && typeof ne.pressure === 'number' && ne.pressure > 0) {
          lastPenPressure.current = ne.pressure;
        }
        if (Platform.OS === 'web' && isDrawing.current && !isPinching.current && typeof ne.getCoalescedEvents === 'function') {
          const list = ne.getCoalescedEvents();
          if (list && list.length > 1) {
            for (const ce of list) {
              const p = ce.pointerType === 'pen' && typeof ce.pressure === 'number' && ce.pressure > 0 ? ce.pressure : undefined;
              coalescedRef.current.push({ pageX: ce.pageX, pageY: ce.pageY, pressure: p });
            }
          }
        }
      }}
      onPointerUp={(e) => { activePointers.current.delete(e.nativeEvent.pointerId); lastPenPressure.current = undefined; }}
      onPointerCancel={(e) => { activePointers.current.delete(e.nativeEvent.pointerId); }}
      {...panResponder.panHandlers}
    >
      <Animated.View style={[{ width, height }, rotationStyle]}>
      <Animated.View style={[{ width, height }, animatedStyle]}>
        <View ref={svgWrapRef} collapsable={false} style={{ width, height }}>
        <Svg
          width={width}
          height={height}
          viewBox={`0 0 ${contentW} ${contentH}`}
          preserveAspectRatio="xMidYMid meet"
          style={StyleSheet.absoluteFill}
        >
          {/* Background */}
          {transparentBg === true
            ? (!hideCheckerForCapture && <CheckerBg width={contentW} height={contentH} />)
            : (isTransparent
              ? <CheckerBg width={contentW} height={contentH} />
              : <Rect x={0} y={0} width={contentW} height={contentH} fill={bgColor} />)
          }

          {/* Grid / Dots overlay */}
          {showGrid && <GridOverlay width={contentW} height={contentH} color={overlayColor} />}
          {showDots && <DotsOverlay width={contentW} height={contentH} color={overlayColor} />}

          {/* Selection masks (outside = keep in place, inside = moves) */}
          {selection && (
            <Defs>
              <Mask id={`${selMaskBase}-out`} maskUnits="userSpaceOnUse" x="0" y="0" width={contentW} height={contentH}>
                <Rect x={0} y={0} width={width} height={height} fill="white" />
                <Polygon points={basePolygonPoints} fill="black" />
              </Mask>
              <Mask id={`${selMaskBase}-in`} maskUnits="userSpaceOnUse" x="0" y="0" width={contentW} height={contentH}>
                <Rect x={0} y={0} width={width} height={height} fill="black" />
                <Polygon points={selPolygonPoints} fill="white" />
              </Mask>
            </Defs>
          )}

          {/* Fantôme de l'outil Formes (contour pointillé). */}
          {shapePreview && (() => {
            const p = shapePreview;
            const common = { stroke: activeColorRef.current, strokeWidth: Math.max(1.5, 2 / Math.max(0.0001, Math.min(width / (contentSizeRef.current?.width ?? width), height / (contentSizeRef.current?.height ?? height)))), strokeDasharray: '8 6', fill: 'none' } as const;
            if (p.kind === 'line') {
              return <Path d={`M ${p.x} ${p.y} L ${p.x + p.w} ${p.y + p.h}`} {...common} />;
            }
            if (p.kind === 'rect') {
              return <Rect x={Math.min(p.x, p.x + p.w)} y={Math.min(p.y, p.y + p.h)} width={Math.abs(p.w)} height={Math.abs(p.h)} {...common} />;
            }
            return <Ellipse cx={p.x + p.w / 2} cy={p.y + p.h / 2} rx={Math.abs(p.w) / 2} ry={Math.abs(p.h) / 2} {...common} />;
          })()}

          {/* Poignées de l'outil Transformer (image du calque actif). */}
          {activeTool === 'transform' && transformSel === 0 && (() => {
            const img = layersRef.current?.find(l => l.id === activeLayerIdRef.current)?.images?.[0];
            if (!img) return null;
            const k = 14 / Math.max(0.0001, Math.min(width / (contentSizeRef.current?.width ?? width), height / (contentSizeRef.current?.height ?? height)));
            const handles = [
              { cx: img.x + img.width, cy: img.y + img.height, color: activeColorRef.current },
              { cx: img.x + img.width, cy: img.y, color: '#ffffff' },
            ];
            return (
              <G>
                <Rect x={img.x} y={img.y} width={img.width} height={img.height} stroke={activeColorRef.current} strokeWidth={2 / Math.max(0.0001, Math.min(width / (contentSizeRef.current?.width ?? width), 1))} strokeDasharray="10 6" fill="none" />
                {handles.map((h, i) => (
                  <Circle key={i} cx={h.cx} cy={h.cy} r={k} fill={h.color} stroke={activeColorRef.current} strokeWidth={2 / Math.max(0.0001, Math.min(width / (contentSizeRef.current?.width ?? width), 1))} />
                ))}
              </G>
            );
          })()}

          {/* Layers. The active layer renders in two masked halves while a
              selection is being dragged; everything else paints normally. */}
          {layers.map(layer => {
            if (layer.id !== activeLayerId || !floating) {
              return (
                <CanvasArt
                  key={layer.id}
                  layers={[layer]}
                  width={contentW}
                  height={contentH}
                  variant={layer.id}
                  pixelated={settings.zoomRendering === 'pixelated'}
                />
              );
            }
            return (
              <G key={layer.id}>
                <CanvasArt
                  layers={[layer]}
                  width={contentW}
                  height={contentH}
                  variant={`${layer.id}-out`}
                  maskId={`${selMaskBase}-out`}
                />
                <CanvasArt
                  layers={[layer]}
                  width={contentW}
                  height={contentH}
                  variant={`${layer.id}-in`}
                  includeFill={false}
                  maskId={`${selMaskBase}-in`}
                  translate={selection!.offset}
                />
              </G>
            );
          })}

          {/* Current stroke preview */}
          {currentStroke && (() => {
            const d = buildSvgPath(currentStroke);
            if (!d) return null;

            if (currentEraserStroke) {
              // Show eraser as semi-transparent white stroke for visual feedback
              return (
                <Path
                  d={d}
                  stroke="rgba(255,255,255,0.6)"
                  strokeWidth={currentStroke.size}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  fill="none"
                />
              );
            }

            return (
              <Path
                d={d}
                stroke={currentStroke.color}
                strokeWidth={currentStroke.size}
                strokeLinecap={getStrokeLinecap(currentStroke.tool)}
                strokeLinejoin="round"
                strokeOpacity={currentStroke.opacity}
                fill="none"
              />
            );
          })()}

          {/* Lasso preview (freeform, while drawing) */}
          {currentLassoPoints.length > 1 && (
            <Polyline
              points={currentLassoPoints.map(p => `${p.x},${p.y}`).join(' ')}
              stroke={SEL_COLOR}
              strokeWidth={1.5}
              strokeDasharray="6,4"
              fill="rgba(78,205,196,0.08)"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {/* Active selection: the actual hand-drawn outline, translated
              live while dragged — no bounding box, no handles. */}
          {selection && (
            <Polygon
              points={selPolygonPoints}
              stroke={SEL_COLOR}
              strokeWidth={1.5}
              strokeDasharray="6,4"
              fill="rgba(78,205,196,0.05)"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </Svg>
        <LiveStrokeOverlay
          width={width}
          height={height}
          contentW={contentW}
          contentH={contentH}
          liveStrokeRef={liveStrokeRef}
          subscribe={subscribeLiveStroke}
          pressureCurve={settings.pressureCurve}
          pixelated={settings.zoomRendering === 'pixelated'}
        />
        </View>
      </Animated.View>
      </Animated.View>
      {/* Vue pixélisée dans l'ESPACE ÉCRAN et HORS de la vue tournée : zoom,
          pan et rotation de vue sont appliqués par PixelatedView, dans Skia,
          en plus proche voisin (jamais par le compositeur, qui lisse). Sous
          la surcouche Mesure, qui reste au-dessus. */}
      {showPixel && pixelSnap && (
        <PixelatedView
          source={pixelSnap.image} width={width} height={height} docW={docW} docH={docH}
          translateX={translateX} translateY={translateY} scale={scale} rotation={rotation}
        />
      )}
      {/* Outil Mesure : hors de la vue zoomée (taille constante à l'écran),
          hors de l'instantané pixélisé, masqué pendant l'export. Tourné avec
          la vue, comme avant. */}
      {activeTool === 'measure' && !pixelSuppressed && measure && (
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, measureRotationStyle]}>
          <MeasureGraphics measure={measure} view={viewParams(lastScale.current, lastTranslateX.current, lastTranslateY.current, width, height, docW, docH)} width={width} height={height} />
        </Animated.View>
      )}
      {/* Indicateur d'angle de vue : visible seulement si la vue est tournée ;
          un appui la remet droite (0°). */}
      {rotationDeg !== 0 && !pixelSuppressed && (
        <Pressable
          onPress={() => { applyRotation(0); bumpMeasureView(); }}
          style={({ pressed }) => [rotStyles.badge, { left: 10 + chromeInsetLeft, backgroundColor: theme.panelBg, borderColor: theme.surfaceBorder }, pressed && { opacity: 0.7 }]}
          hitSlop={6}
          accessibilityLabel={`Vue tournée de ${rotationDeg}°, appuyer pour remettre à 0°`}
        >
          <Text style={[rotStyles.badgeText, { color: theme.textPrimary }]}>⟲ {rotationDeg}°</Text>
        </Pressable>
      )}
      {/* Retour visuel de la pipette (appui long / Alt+clic) : pastille de la
          couleur prélevée au-dessus du doigt. Affichage seul. */}
      {pickFeedback && !pixelSuppressed && (
        <View
          pointerEvents="none"
          style={[pickStyles.bubble, {
            left: pickFeedback.x - 28,
            top: Math.max(4, pickFeedback.y - 92),
            backgroundColor: pickFeedback.color ?? 'transparent',
            borderColor: theme.surfaceBorder,
          }]}
        >
          {!pickFeedback.color && <Text style={pickStyles.none}>∅</Text>}
        </View>
      )}
      {activeTool === 'measure' && !pixelSuppressed && (
        <MeasurePanel
          accent={theme.accent}
          mode={measureMode} setMode={changeMeasureMode}
          snap15={snap15} setSnap15={setSnap15}
          snapEnds={snapEnds} setSnapEnds={setSnapEnds}
          measure={measure}
          onLen={measureLen} onDeg={measureDeg}
          onTrace={measureTrace} onClear={measureClear}
        />
      )}
    </View>
  );
});

DrawingCanvas.displayName = 'DrawingCanvas';

const styles = StyleSheet.create({
  container: { overflow: 'hidden' },
});

const rotStyles = StyleSheet.create({
  badge: {
    position: 'absolute', left: 10, bottom: 10, paddingHorizontal: 10, paddingVertical: 6,
    borderRadius: 16, borderWidth: 1, minHeight: 32, justifyContent: 'center',
  },
  badgeText: { fontSize: 13, fontWeight: '600' },
});

/** Appui long → pipette : délai et tolérance de mouvement. */
// Outils qui ne modifient pas le dessin : la vue pixélisée reste affichée.
const PIXEL_KEEP_TOOLS = new Set<string>(['measure', 'eyedropper']);
// Un peu après le délai d'attente d'un trait : un pinch est déjà détecté.
const PIXEL_LIVE_DELAY_MS = STROKE_START_DELAY_MS + 10;
// Filet : vue pixélisée rendue au plus tard après ce délai si le trait
// commité n'a pas (encore) changé les calques.
const PIXEL_HOLD_MAX_MS = 300;
// Délai avant de libérer une image d'instantané remplacée.
const PIXEL_DISPOSE_DELAY_MS = 500;
const LONG_PRESS_MS = 500;
const LONG_PRESS_TOLERANCE_PX = 8;

const pickStyles = StyleSheet.create({
  bubble: {
    position: 'absolute', width: 56, height: 56, borderRadius: 28, borderWidth: 3,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 6,
  },
  none: { fontSize: 22, color: '#888' },
});

export default React.memo(DrawingCanvas);
