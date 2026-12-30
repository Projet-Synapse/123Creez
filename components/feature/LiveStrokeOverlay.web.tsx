// Surface dédiée au trait en cours (web / Electron) : stocké hors de React,
// peint au plus une fois par image d'animation (requestAnimationFrame).
// Résultat : 0 re-rendu React par événement pointeur, même sur une toile de
// 1 000 traits.
import React, { useEffect, useRef } from 'react';
import type { StrokePath } from '@/contexts/CanvasContext';
import { pressureDiameter } from '@/services/rasterTiles';

export interface LiveStrokeOverlayProps {
  width: number;
  height: number;
  contentW: number;
  contentH: number;
  liveStrokeRef: React.MutableRefObject<StrokePath | null>;
  subscribe: (fn: () => void) => () => void;
  pressureCurve?: string;
  pixelated?: boolean;
}

export const LiveStrokeOverlay: React.FC<LiveStrokeOverlayProps> = ({
  width, height, contentW, contentH, liveStrokeRef, subscribe, pressureCurve = 'linear', pixelated = false,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawnIdRef = useRef<string | null>(null);
  const drawnCountRef = useRef<number>(0);
  const hasInkRef = useRef<boolean>(false);
  const curveRef = useRef(pressureCurve);
  curveRef.current = pressureCurve;

  useEffect(() => {
    let raf = 0;

    const draw = () => {
      raf = 0;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const stroke = liveStrokeRef.current;
      if (!stroke || stroke.points.length === 0) {
        if (hasInkRef.current) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          hasInkRef.current = false;
        }
        drawnIdRef.current = null;
        drawnCountRef.current = 0;
        return;
      }

      if (drawnIdRef.current !== stroke.id) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        drawnIdRef.current = stroke.id;
        drawnCountRef.current = 0;
      }

      const isEraser = stroke.tool === 'eraser';
      canvas.style.opacity = isEraser ? '0.6' : String(Math.max(0, Math.min(1, stroke.opacity)));

      ctx.imageSmoothingEnabled = stroke.tool !== 'pencil' && !pixelated;
      ctx.strokeStyle = isEraser ? '#ffffff' : stroke.color;
      ctx.fillStyle = isEraser ? '#ffffff' : stroke.color;
      ctx.lineCap = stroke.tool === 'pencil' ? 'square' : 'round';
      ctx.lineJoin = 'round';

      const pts = stroke.points;
      const startIdx = drawnCountRef.current;
      if (startIdx >= pts.length) return;

      if (startIdx === 0) {
        const p0 = pts[0];
        const sz = pressureDiameter(stroke.size, p0.pressure, curveRef.current);
        ctx.beginPath();
        ctx.arc(p0.x, p0.y, Math.max(0.5, sz / 2), 0, Math.PI * 2);
        ctx.fill();
      }

      const fromIdx = Math.max(1, startIdx);
      for (let i = fromIdx; i < pts.length; i++) {
        const prev = pts[i - 1];
        const curr = pts[i];
        const pMid = prev.pressure != null || curr.pressure != null
          ? ((prev.pressure ?? curr.pressure ?? 1) + (curr.pressure ?? prev.pressure ?? 1)) / 2
          : undefined;
        ctx.lineWidth = pressureDiameter(stroke.size, pMid, curveRef.current);
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(curr.x, curr.y);
        ctx.stroke();
      }

      drawnCountRef.current = pts.length;
      hasInkRef.current = true;
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };

    const unsub = subscribe(schedule);
    // Synchronise l'état initial si un trait est déjà actif au montage.
    schedule();
    return () => {
      unsub();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [liveStrokeRef, subscribe, contentW, contentH, pixelated]);

  return (
    <canvas
      ref={canvasRef}
      width={Math.max(1, Math.round(contentW))}
      height={Math.max(1, Math.round(contentH))}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width,
        height,
        pointerEvents: 'none',
        objectFit: 'contain',
        imageRendering: pixelated ? 'pixelated' : 'auto',
      }}
    />
  );
};
