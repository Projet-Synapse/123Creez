// Curseur maison : n'utilise pas @react-native-community/slider, dont
// l'implémentation web appelle ReactDOM.findDOMNode (absent de React 19 :
// « findDOMNode is not a function »). Compatible souris, doigt et stylet.
import React, { useMemo, useRef } from 'react';
import {
  View, PanResponder, StyleSheet, ViewStyle, StyleProp, GestureResponderEvent, LayoutChangeEvent,
} from 'react-native';

export interface AppSliderProps {
  value: number;
  minimumValue?: number;
  maximumValue?: number;
  step?: number;
  onValueChange?: (value: number) => void;
  onSlidingComplete?: (value: number) => void;
  minimumTrackTintColor?: string;
  maximumTrackTintColor?: string;
  thumbTintColor?: string;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  disabled?: boolean;
  /** Piste verticale : le haut correspond au maximum. */
  vertical?: boolean;
}

const THUMB = 18;

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

function snap(n: number, min: number, max: number, step?: number) {
  let v = n;
  if (step && step > 0) v = Math.round((v - min) / step) * step + min;
  const rounded = Math.round(v * 1000) / 1000;
  return clamp(rounded, min, max);
}

export default function AppSlider({
  value,
  minimumValue = 0,
  maximumValue = 1,
  step,
  onValueChange,
  onSlidingComplete,
  minimumTrackTintColor = '#4ecdc4',
  maximumTrackTintColor = '#3a3a3a',
  thumbTintColor = '#4ecdc4',
  style,
  accessibilityLabel,
  disabled = false,
  vertical = false,
}: AppSliderProps) {
  const box = useRef({ x: 0, y: 0, w: 1, h: 1 });
  const viewRef = useRef<View>(null);
  const latest = useRef(value);
  latest.current = value;
  const propsRef = useRef({ minimumValue, maximumValue, step, onValueChange, onSlidingComplete, disabled, vertical });
  propsRef.current = { minimumValue, maximumValue, step, onValueChange, onSlidingComplete, disabled, vertical };

  const apply = (pageX: number, pageY: number, done: boolean) => {
    const p = propsRef.current;
    if (p.disabled) return;
    const { x, y, w, h } = box.current;
    const span = Math.max(1e-6, p.maximumValue - p.minimumValue);
    let ratio: number;
    if (p.vertical) {
      const usable = Math.max(1, h - THUMB);
      ratio = 1 - clamp((pageY - y - THUMB / 2) / usable, 0, 1);
    } else {
      const usable = Math.max(1, w - THUMB);
      ratio = clamp((pageX - x - THUMB / 2) / usable, 0, 1);
    }
    const next = snap(p.minimumValue + ratio * span, p.minimumValue, p.maximumValue, p.step);
    latest.current = next;
    p.onValueChange?.(next);
    if (done) p.onSlidingComplete?.(next);
  };

  const fromEvent = (evt: GestureResponderEvent, done: boolean) => {
    const ne = evt.nativeEvent as { pageX?: number; pageY?: number; locationX?: number; locationY?: number };
    const node = viewRef.current;
    if (node && typeof node.measureInWindow === 'function' && ne.pageX != null && ne.pageY != null) {
      node.measureInWindow((x, y, w, h) => {
        box.current = { x, y, w: w || box.current.w, h: h || box.current.h };
        apply(ne.pageX!, ne.pageY!, done);
      });
      return;
    }
    const lx = ne.locationX ?? 0;
    const ly = ne.locationY ?? 0;
    apply(box.current.x + lx, box.current.y + ly, done);
  };

  // fromEvent lit uniquement des refs.
  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => !propsRef.current.disabled,
    onMoveShouldSetPanResponder: () => !propsRef.current.disabled,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (evt) => fromEvent(evt, false),
    onPanResponderMove: (evt) => fromEvent(evt, false),
    onPanResponderRelease: (evt) => fromEvent(evt, true),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    box.current = { ...box.current, w: width, h: height };
    viewRef.current?.measureInWindow?.((x, y, w, h) => {
      box.current = { x, y, w: w || width, h: h || height };
    });
  };

  const span = Math.max(1e-6, maximumValue - minimumValue);
  const ratio = clamp((value - minimumValue) / span, 0, 1);

  return (
    <View
      ref={viewRef}
      onLayout={onLayout}
      {...responder.panHandlers}
      accessibilityRole="adjustable"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: minimumValue, max: maximumValue, now: value }}
      style={[vertical ? styles.vertical : styles.horizontal, style]}
    >
      {vertical ? (
        <>
          <View style={[styles.vTrack, { backgroundColor: maximumTrackTintColor }]} />
          <View style={[styles.vFill, { backgroundColor: minimumTrackTintColor, height: `${ratio * 100}%` }]} />
          <View
            pointerEvents="none"
            style={[
              styles.thumb,
              {
                backgroundColor: thumbTintColor,
                bottom: `${ratio * 100}%`,
                marginBottom: -THUMB / 2,
                left: '50%',
                marginLeft: -THUMB / 2,
              },
            ]}
          />
        </>
      ) : (
        <>
          <View style={[styles.hTrack, { backgroundColor: maximumTrackTintColor }]} />
          <View style={[styles.hFill, { backgroundColor: minimumTrackTintColor, width: `${ratio * 100}%` }]} />
          <View
            pointerEvents="none"
            style={[
              styles.thumb,
              {
                backgroundColor: thumbTintColor,
                left: `${ratio * 100}%`,
                marginLeft: -THUMB / 2,
                top: '50%',
                marginTop: -THUMB / 2,
              },
            ]}
          />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  horizontal: { height: 36, justifyContent: 'center', minWidth: 40 },
  vertical: { width: 44, alignItems: 'center', minHeight: 80 },
  hTrack: { position: 'absolute', left: 0, right: 0, height: 4, borderRadius: 2 },
  hFill: { position: 'absolute', left: 0, height: 4, borderRadius: 2 },
  vTrack: { position: 'absolute', top: 0, bottom: 0, width: 4, borderRadius: 2 },
  vFill: { position: 'absolute', bottom: 0, width: 4, borderRadius: 2 },
  thumb: {
    position: 'absolute',
    width: THUMB,
    height: THUMB,
    borderRadius: THUMB / 2,
  },
});
