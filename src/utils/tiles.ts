/**
 * Dynmap tile naming, directory sharding, and quadtree coordinate helpers.
 */

export interface TileCoordinates {
  prefix: string;
  zoom: number;
  x: number;
  y: number;
  dir: string;
  ext: string;
}

const TILE_PATH_RE = /^([^/]+)\/(-?\d+_-?\d+)\/(z*)_?(-?\d+)_(-?\d+)\.([a-zA-Z0-9]+)$/;
const TILE_DIR_STRIDE = 32;

export function computeTileDir(x: number, y: number): string {
  return `${Math.floor(x / TILE_DIR_STRIDE)}_${Math.floor(y / TILE_DIR_STRIDE)}`;
}

export function formatTileFilename(zoom: number, x: number, y: number, ext?: string): string {
  if (!Number.isInteger(zoom) || zoom < 0) {
    throw new Error(`Invalid tile zoom level: ${zoom}`);
  }
  const zPrefix = zoom > 0 ? `${'z'.repeat(zoom)}_` : '';
  const base = `${zPrefix}${x}_${y}`;
  return ext ? `${base}.${ext}` : base;
}

export function formatTileRelativePath(
  prefix: string,
  zoom: number,
  x: number,
  y: number,
  ext: string
): string {
  return `${prefix}/${computeTileDir(x, y)}/${formatTileFilename(zoom, x, y, ext)}`;
}

export function parseTileRelativePath(tilePath: string): TileCoordinates {
  const normalized = tilePath.replace(/^\/+/, '');
  const match = TILE_PATH_RE.exec(normalized);
  if (!match) {
    throw new Error(`Invalid Dynmap tile path: "${tilePath}"`);
  }
  const [, prefix, dir, zStr, xStr, yStr, ext] = match;
  const x = Number.parseInt(xStr, 10);
  const y = Number.parseInt(yStr, 10);
  const zoom = zStr.length;

  if (zoom === 0 && normalized.includes('/_')) {
    throw new Error(`Native tile must not have leading underscore: "${tilePath}"`);
  }

  return { prefix, zoom, x, y, dir, ext };
}

export function tileStepForZoom(zoom: number): number {
  if (!Number.isInteger(zoom) || zoom < 0) {
    throw new Error(`Invalid zoom: ${zoom}`);
  }
  return 2 ** zoom;
}

export function snapTileCoord(coord: number, zoom: number): number {
  const step = tileStepForZoom(zoom);
  return Math.floor(coord / step) * step;
}

export function snapTileYCoord(coord: number, zoom: number): number {
  const step = tileStepForZoom(zoom);
  return Math.ceil(coord / step) * step || 0;
}

export function getParentTile(zoom: number, x: number, y: number): { zoom: number; x: number; y: number } {
  const parentZoom = zoom + 1;
  return {
    zoom: parentZoom,
    x: snapTileCoord(x, parentZoom),
    y: snapTileYCoord(y, parentZoom),
  };
}

export function getChildTiles(
  zoom: number,
  x: number,
  y: number
): Array<{ zoom: number; x: number; y: number }> {
  if (zoom < 1) {
    return [];
  }
  const childZoom = zoom - 1;
  const offset = tileStepForZoom(childZoom);
  const baseX = snapTileCoord(x, zoom);
  const baseY = snapTileYCoord(y, zoom);
  return [
    { zoom: childZoom, x: baseX, y: baseY },
    { zoom: childZoom, x: baseX + offset, y: baseY },
    { zoom: childZoom, x: baseX, y: baseY - offset },
    { zoom: childZoom, x: baseX + offset, y: baseY - offset },
  ];
}
