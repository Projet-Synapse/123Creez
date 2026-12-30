import React, { useEffect, useState } from 'react';
import { G, Image as SvgImage } from 'react-native-svg';
import { composeRasterDisplay, peekRasterDisplay } from '@/services/rasterComposite';
import type { DisplayImage, DisplayRaster } from '@/services/rasterDisplay';

export default function RasterLayerImage({ raster, dx, dy }: { raster: DisplayRaster; dx: number; dy: number }) {
  const cached = peekRasterDisplay(raster);
  const [state, setState] = useState<{ tiles: DisplayRaster['tiles']; image: DisplayImage | null } | null>(null);
  const count = Object.values(raster.tiles ?? {}).filter(Boolean).length;

  useEffect(() => {
    if (count < 2) return;
    let cancelled = false;
    const tiles = raster.tiles;
    void composeRasterDisplay({ tile: raster.tile, w: raster.w, h: raster.h, tiles }).then(image => {
      if (!cancelled) setState({ tiles, image });
    });
    return () => { cancelled = true; };
  }, [count, raster.tile, raster.w, raster.h, raster.tiles]);

  const current = cached ?? (state && state.tiles === raster.tiles ? state.image : null);
  if (count > 1 && current) {
    return (
      <SvgImage
        href={{ uri: current.url }}
        x={current.x + dx}
        y={current.y + dy}
        width={current.width}
        height={current.height}
        preserveAspectRatio="none"
      />
    );
  }
  return (
    <G>
      {Object.entries(raster.tiles ?? {}).map(([k, url]) => {
        if (!url) return null;
        const [tx, ty] = k.split(',').map(Number);
        const t = raster.tile || 256;
        return (
          <SvgImage
            key={'px-' + k}
            href={{ uri: url }}
            x={tx * t + dx}
            y={ty * t + dy}
            width={t}
            height={t}
            preserveAspectRatio="none"
          />
        );
      })}
    </G>
  );
}
