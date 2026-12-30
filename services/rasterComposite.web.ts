import { CompositeCache, type DisplayRaster, type DisplayImage } from './rasterDisplay';

const cache = new CompositeCache();
const decoded = new Map<string, Promise<HTMLImageElement>>();
const DECODED_MAX = 64;

function load(url: string): Promise<HTMLImageElement> {
  const hit = decoded.get(url);
  if (hit) {
    decoded.delete(url);
    decoded.set(url, hit);
    return hit;
  }
  const p = new Promise<HTMLImageElement>((resolve, reject) => {
    const im = new window.Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('tile decode'));
    im.src = url;
  });
  decoded.set(url, p);
  p.catch(() => { if (decoded.get(url) === p) decoded.delete(url); });
  while (decoded.size > DECODED_MAX) {
    const first = decoded.keys().next().value;
    if (first === undefined) break;
    decoded.delete(first);
  }
  return p;
}

export function composeRasterDisplay(raster: DisplayRaster): Promise<DisplayImage | null> {
  return cache.get(raster, async b => {
    const c = document.createElement('canvas');
    c.width = b.width;
    c.height = b.height;
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('canvas 2d');
    ctx.imageSmoothingEnabled = false;
    const images = await Promise.all(b.entries.map(e => load(e.url)));
    b.entries.forEach((e, i) => {
      const im = images[i];
      ctx.drawImage(im, 0, 0, e.width, e.height, e.x - b.x, e.y - b.y, e.width, e.height);
    });
    const url = c.toDataURL('image/png');
    c.width = 0;
    c.height = 0;
    return url;
  });
}

export function peekRasterDisplay(raster: DisplayRaster): DisplayImage | null {
  return cache.peek(raster);
}
