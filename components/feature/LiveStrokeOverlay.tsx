// Surface dédiée au trait en cours (Android / iOS) : abonnée au buffer
// mutable hors React, redessinée au plus une fois par image d'animation (rAF)
// sans re-rendre DrawingCanvas ni les autres calques.
import React, { useEffect, useState } from 'react';
import { StyleSheet } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import type { StrokePath } from '@/contexts/CanvasContext';
import { buildSvgPath, strokeLinecap } from '@/services/strokePath';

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
  width, height, contentW, contentH, liveStrokeRef, subscribe,
}) => {
  const [, setTick] = useState(0);

  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          setTick(t => (t + 1) & 0x7fffffff);
        });
      }
    };
    const unsub = subscribe(schedule);
    return () => {
      unsub();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [subscribe]);

  const stroke = liveStrokeRef.current;
  if (!stroke || stroke.points.length === 0) return null;
  const d = buildSvgPath(stroke);
  if (!d) return null;
  const isEraser = stroke.tool === 'eraser';

  return (
    <Svg
      pointerEvents="none"
      width={width}
      height={height}
      viewBox={`0 0 ${contentW} ${contentH}`}
      preserveAspectRatio="xMidYMid meet"
      style={StyleSheet.absoluteFill}
    >
      <Path
        d={d}
        stroke={isEraser ? 'rgba(255,255,255,0.6)' : stroke.color}
        strokeWidth={stroke.size}
        strokeLinecap={isEraser ? 'round' : strokeLinecap(stroke.tool)}
        strokeLinejoin="round"
        strokeOpacity={isEraser ? 1 : stroke.opacity}
        fill="none"
      />
    </Svg>
  );
};
