// Deux curseurs verticaux Taille / Opacité, façon IbisPaint X.
// Toujours visibles dans l'éditeur (hors plein écran), avec − et + de 44 px.
import React from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import AppSlider from '@/components/feature/AppSlider';
import { useCanvas } from '@/hooks/useCanvas';
import { useTheme } from '@/hooks/useTheme';
import { editorChromeBg } from '@/services/editorChrome';

function clampBrushSize(n: number) {
  return Math.max(1, Math.min(80, Math.round(n)));
}
function clampOpacity(n: number) {
  return Math.max(0.05, Math.min(1, Math.round(n * 100) / 100));
}

function Step({ icon, label, onPress, color }: { icon: 'minus' | 'plus'; label: string; onPress: () => void; color: string }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityLabel={label}
      style={({ pressed }) => [styles.step, pressed && { opacity: 0.65 }]}
    >
      <MaterialCommunityIcons name={icon} size={22} color={color} />
    </Pressable>
  );
}

export default function BrushSideSliders({ right }: { right: number }) {
  const { brushSize, setBrushSize, brushOpacity, setBrushOpacity } = useCanvas();
  const { theme } = useTheme();
  const bg = editorChromeBg(theme.panelBg);

  return (
    <View pointerEvents="box-none" style={[styles.wrap, { right }]}>
      <View style={[styles.rail, { backgroundColor: bg, borderColor: theme.surfaceBorder }]}>
        <Text style={[styles.caption, { color: theme.textSecondary }]}>Taille</Text>
        <Step icon="plus" label="Augmenter la taille" color={theme.textPrimary} onPress={() => setBrushSize(clampBrushSize(brushSize + 1))} />
        <AppSlider
          vertical
          style={styles.track}
          minimumValue={1}
          maximumValue={80}
          step={1}
          value={brushSize}
          onValueChange={setBrushSize}
          minimumTrackTintColor={theme.accent}
          maximumTrackTintColor={theme.surfaceBorder}
          thumbTintColor={theme.accent}
          accessibilityLabel="Taille du pinceau"
        />
        <Step icon="minus" label="Diminuer la taille" color={theme.textPrimary} onPress={() => setBrushSize(clampBrushSize(brushSize - 1))} />
        <Text style={[styles.value, { color: theme.textPrimary }]}>{Math.round(brushSize)}</Text>
      </View>

      <View style={[styles.rail, { backgroundColor: bg, borderColor: theme.surfaceBorder }]}>
        <Text style={[styles.caption, { color: theme.textSecondary }]}>Opacité</Text>
        <Step icon="plus" label="Augmenter l'opacité" color={theme.textPrimary} onPress={() => setBrushOpacity(clampOpacity(brushOpacity + 0.05))} />
        <AppSlider
          vertical
          style={styles.track}
          minimumValue={0.05}
          maximumValue={1}
          step={0.01}
          value={brushOpacity}
          onValueChange={setBrushOpacity}
          minimumTrackTintColor={theme.accentGold}
          maximumTrackTintColor={theme.surfaceBorder}
          thumbTintColor={theme.accentGold}
          accessibilityLabel="Opacité du pinceau"
        />
        <Step icon="minus" label="Diminuer l'opacité" color={theme.textPrimary} onPress={() => setBrushOpacity(clampOpacity(brushOpacity - 0.05))} />
        <Text style={[styles.value, { color: theme.textPrimary }]}>{Math.round(brushOpacity * 100)}%</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    top: 48,
    bottom: 108,
    width: 52,
    justifyContent: 'center',
    gap: 10,
    zIndex: 25,
  },
  rail: {
    flex: 1,
    maxHeight: 280,
    minHeight: 180,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    paddingVertical: 4,
  },
  caption: { fontSize: 10, fontWeight: '700', marginTop: 2 },
  track: { flex: 1, width: 44, alignSelf: 'center' },
  step: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  value: { fontSize: 11, fontWeight: '700', marginBottom: 2 },
});
