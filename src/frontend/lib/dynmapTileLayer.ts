import L from 'leaflet';
import { DYNMAP_TILE_SIZE } from '../../utils/projection';
import { loadTileWithAncestorFallback, MAX_UNDERZOOM } from './dynmapCrs';

/**
 * Leaflet grid layer rendering archived Dynmap tiles with ancestor fallback.
 */

export interface DynmapTileLayerHandle {
  layer: L.GridLayer;
  refresh: (t: number) => void;
  isLoading: () => boolean;
  dispose: () => void;
}

interface ActiveTileEntry {
  canvas: HTMLCanvasElement;
  coords: L.Coords;
  abort: AbortController;
  done: L.DoneCallback;
  doneCalled: boolean;
}

function drawTileCanvas(
  canvas: HTMLCanvasElement,
  res: { img: HTMLImageElement; crop: { sx: number; sy: number; sw: number; sh: number } | null } | null
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  canvas.classList.toggle('dynmap-tile-upscaled', res?.crop != null);
  ctx.clearRect(0, 0, DYNMAP_TILE_SIZE, DYNMAP_TILE_SIZE);
  if (!res) return;
  ctx.imageSmoothingEnabled = false;
  if (res.crop) {
    ctx.drawImage(
      res.img,
      res.crop.sx,
      res.crop.sy,
      res.crop.sw,
      res.crop.sh,
      0,
      0,
      DYNMAP_TILE_SIZE,
      DYNMAP_TILE_SIZE
    );
  } else {
    ctx.drawImage(res.img, 0, 0, DYNMAP_TILE_SIZE, DYNMAP_TILE_SIZE);
  }
}

export function createDynmapTileLayer(params: {
  world: string;
  map: string;
  mapZoomOut: number;
  getTime: () => number;
  onLoadingChange?: (loading: boolean) => void;
}): DynmapTileLayerHandle {
  const { world, map, mapZoomOut, getTime, onLoadingChange } = params;
  const activeTiles = new Map<string, ActiveTileEntry>();
  const tileKeyOf = (coords: L.Coords) => `${coords.x}:${coords.y}:${coords.z}`;
  let pendingLoads = 0;

  const beginLoad = (): (() => void) => {
    let settled = false;
    pendingLoads += 1;
    if (pendingLoads === 1) onLoadingChange?.(true);
    return () => {
      if (settled) return;
      settled = true;
      pendingLoads = Math.max(0, pendingLoads - 1);
      if (pendingLoads === 0) onLoadingChange?.(false);
    };
  };

  const DynmapTileGrid = L.GridLayer.extend({
    createTile(this: L.GridLayer, coords: L.Coords, done: L.DoneCallback) {
      const canvas = document.createElement('canvas');
      canvas.width = DYNMAP_TILE_SIZE;
      canvas.height = DYNMAP_TILE_SIZE;
      const controller = new AbortController();
      const key = tileKeyOf(coords);
      const entry: ActiveTileEntry = {
        canvas,
        coords,
        abort: controller,
        done,
        doneCalled: false,
      };
      activeTiles.set(key, entry);

      const finish = beginLoad();
      void loadTileWithAncestorFallback({
        world,
        map,
        mapZoomOut,
        coords,
        t: getTime(),
        signal: controller.signal,
      })
        .then((res) => {
          if (!controller.signal.aborted && activeTiles.get(key) === entry) {
            drawTileCanvas(canvas, res);
          }
          if (!entry.doneCalled) {
            entry.doneCalled = true;
            done(undefined, canvas);
          }
        })
        .finally(finish);

      return canvas;
    },
  });

  const layer = new (DynmapTileGrid as unknown as new (opts: L.GridLayerOptions) => L.GridLayer)({
    tileSize: DYNMAP_TILE_SIZE,
    noWrap: true,
    minZoom: -MAX_UNDERZOOM,
    minNativeZoom: 0,
  });
  layer.on('tileunload', (ev: L.TileEvent) => {
    const key = tileKeyOf(ev.coords);
    const entry = activeTiles.get(key);
    if (entry && entry.canvas === (ev.tile as unknown as HTMLCanvasElement)) {
      entry.abort.abort();
      activeTiles.delete(key);
    }
  });

  const refresh = (nextT: number) => {
    for (const [key, entry] of activeTiles.entries()) {
      entry.abort.abort();
      if (!entry.doneCalled) {
        entry.doneCalled = true;
        entry.done(undefined, entry.canvas);
      }
      const controller = new AbortController();
      entry.abort = controller;
      const finish = beginLoad();
      void loadTileWithAncestorFallback({
        world,
        map,
        mapZoomOut,
        coords: entry.coords,
        t: nextT,
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted || activeTiles.get(key) !== entry) return;
          drawTileCanvas(entry.canvas, res);
        })
        .finally(finish);
    }
  };

  const dispose = () => {
    for (const entry of activeTiles.values()) {
      entry.abort.abort();
    }
    activeTiles.clear();
    if (pendingLoads > 0) {
      pendingLoads = 0;
      onLoadingChange?.(false);
    }
  };

  return { layer, refresh, isLoading: () => pendingLoads > 0, dispose };
}
