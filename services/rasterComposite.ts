import { Skia, ImageFormat } from '@shopify/react-native-skia';
import { CompositeCache, type DisplayRaster, type DisplayImage } from './rasterDisplay';

const cache = new CompositeCache();

export function composeRasterDisplay(raster: DisplayRaster): Promise<DisplayImage | null> {
  return cache.get(raster, b => {
    const surface = Skia.Surface.Make(b.width, b.height);
    if (!surface) throw new Error('Skia surface');
    try {
      const canvas = surface.getCanvas();
      for (const e of b.entries) {
        const data = Skia.Data.fromBase64(e.url.slice(e.url.indexOf(',') + 1));
        const img = Skia.Image.MakeImageFromEncoded(data);
        data.dispose();
        if (!img) throw new Error('Skia tile decode');
        try {
          canvas.drawImage(img, e.x - b.x, e.y - b.y);
        } finally {
          img.dispose();
        }
      }
      surface.flush();
      const snapshot = surface.makeImageSnapshot();
      try {
        return 'data:image/png;base64,' + snapshot.encodeToBase64(ImageFormat.PNG, 100);
      } finally {
        snapshot.dispose();
      }
    } finally {
      surface.dispose();
    }
  });
}

export function peekRasterDisplay(raster: DisplayRaster): DisplayImage | null {
  return cache.peek(raster);
}
