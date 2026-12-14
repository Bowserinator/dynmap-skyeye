import L from 'leaflet';
import { clamp } from '../../utils/math';
import { DEFAULT_SEALEVEL, DYNMAP_TILE_SIZE, DynmapProjection } from '../../utils/projection';
import { getParentTile, tileStepForZoom } from '../../utils/tiles';
import type { SkyeyeMapMetadata } from '../types';

/**
 * Custom Leaflet CRS and ancestor-overzoom tile helpers built from DynmapProjection.
 */

export function createDynmapCrs(mapMeta: SkyeyeMapMetadata): {
  crs: L.CRS;
  proj: DynmapProjection;
  mapZoomOut: number;
} {
  const proj = new DynmapProjection({
    worldtomap: mapMeta.worldtomap,
    maptoworld: mapMeta.maptoworld,
    tileSize: DYNMAP_TILE_SIZE,
  });
  const mapZoomOut = Math.max(0, mapMeta.mapzoomout);

  const flatProjection: L.Projection = {
    project(latlng: L.LatLng): L.Point {
      return L.point(latlng.lng, latlng.lat);
    },
    unproject(point: L.Point): L.LatLng {
      return L.latLng(point.y, point.x);
    },
    bounds: L.bounds([-1e7, -1e7], [1e7, 1e7]),
  };

  const crs: L.CRS = L.Util.extend({}, L.CRS.Simple, {
    projection: flatProjection,
    transformation: new L.Transformation(1, 0, -1, DYNMAP_TILE_SIZE),
    scale(zoom: number): number {
      return Math.pow(2, zoom - mapZoomOut);
    },
    zoom(scale: number): number {
      return Math.log(scale) / Math.LN2 + mapZoomOut;
    },
    infinite: true,
  });

  return { crs, proj, mapZoomOut };
}

export function worldToLeafletLatLng(
  proj: DynmapProjection,
  x: number,
  y: number,
  z: number
): L.LatLng {
  const mp = proj.worldToMap(x, y, z);
  return L.latLng(mp.v, mp.u);
}

export function leafletLatLngToWorld(
  proj: DynmapProjection,
  latlng: L.LatLng,
  targetY = DEFAULT_SEALEVEL
): { x: number; y: number; z: number } {
  return proj.mapPixelAtWorldY(latlng.lng, latlng.lat, targetY);
}

export function leafletTileToDynmapTile(
  coords: L.Coords,
  mapZoomOut: number
): { dynmapZoom: number; x: number; y: number; step: number } {
  const dynmapZoom = mapZoomOut - coords.z;
  const clampedZoom = Math.max(0, dynmapZoom);
  const step = tileStepForZoom(clampedZoom);
  return {
    dynmapZoom,
    x: coords.x * step,
    y: -coords.y * step || 0,
    step,
  };
}

export function dynmapTileLatLngBounds(tile: { zoom: number; x: number; y: number }): L.LatLngBounds {
  const step = tileStepForZoom(tile.zoom);
  return L.latLngBounds(
    [(tile.y + 1 - step) * DYNMAP_TILE_SIZE, tile.x * DYNMAP_TILE_SIZE],
    [(tile.y + 1) * DYNMAP_TILE_SIZE, (tile.x + step) * DYNMAP_TILE_SIZE]
  );
}

export function computeAncestorCropRect(
  child: { zoom: number; x: number; y: number },
  ancestor: { zoom: number; x: number; y: number },
  tileSize = DYNMAP_TILE_SIZE
): { sx: number; sy: number; sw: number; sh: number } {
  const childStep = tileStepForZoom(child.zoom);
  const ancStep = tileStepForZoom(ancestor.zoom);
  const fx = (child.x - ancestor.x) / ancStep;
  const fw = childStep / ancStep;
  const fy = (ancestor.y - child.y) / ancStep;
  const fh = childStep / ancStep;
  return {
    sx: fx * tileSize,
    sy: fy * tileSize,
    sw: fw * tileSize,
    sh: fh * tileSize,
  };
}

export const MAX_OVERZOOM = 3;
export const MAX_UNDERZOOM = 1;
const MAX_MAP_TILT_DEG = 75;

function compassViewDeg(mapMeta: SkyeyeMapMetadata): number {
  const view = (mapMeta.compassview || '').toUpperCase();
  if (view === 'N') return 0;
  if (view === 'NE') return 45;
  if (view === 'E') return 90;
  if (view === 'SE') return 135;
  if (view === 'S') return 180;
  if (view === 'SW') return 225;
  if (view === 'W') return 270;
  if (view === 'NW') return 315;
  return 0;
}

function northMapVector(mapMeta: SkyeyeMapMetadata): { du: number; dv: number } {
  const proj = new DynmapProjection({
    worldtomap: mapMeta.worldtomap,
    maptoworld: mapMeta.maptoworld,
  });
  const origin = proj.worldToMap(0, DEFAULT_SEALEVEL, 0);
  const north = proj.worldToMap(0, DEFAULT_SEALEVEL, -100);
  return { du: north.u - origin.u, dv: north.v - origin.v };
}

/**
 * Angle in degrees the camera is pitched away from looking straight down (0 for flat maps).
 */
export function computeMapTiltDeg(mapMeta: SkyeyeMapMetadata): number {
  const inclination = mapMeta.inclination;
  if (inclination === null || !Number.isFinite(inclination)) return 0;
  return clamp(90 - inclination, 0, MAX_MAP_TILT_DEG);
}


/**
 * Compass orientation as a flat ground-plane rotation plus the camera tilt it is viewed under.
 */
export function computeCompassPose(mapMeta: SkyeyeMapMetadata): {
  rotationDeg: number;
  tiltDeg: number;
} {
  const tiltDeg = computeMapTiltDeg(mapMeta);
  const { du, dv } = northMapVector(mapMeta);
  if (Math.hypot(du, dv) < 1e-6) {
    return { rotationDeg: compassViewDeg(mapMeta), tiltDeg };
  }
  const verticalScale = Math.cos((tiltDeg * Math.PI) / 180);
  const deg = Math.round((Math.atan2(du, dv / verticalScale) * 180) / Math.PI);
  return { rotationDeg: ((deg % 360) + 360) % 360, tiltDeg };
}


export async function loadTileWithAncestorFallback(params: {
  world: string;
  map: string;
  mapZoomOut: number;
  coords: L.Coords;
  t: number;
  signal?: AbortSignal;
}): Promise<{ img: HTMLImageElement; crop: { sx: number; sy: number; sw: number; sh: number } | null } | null> {
  const { world, map, mapZoomOut, coords, t, signal } = params;
  const rawDynmapZoom = mapZoomOut - coords.z;
  const stepAtNative = rawDynmapZoom < 0 ? Math.pow(2, -rawDynmapZoom) : 1;

  // Map requested Leaflet tile into native/zoomed Dynmap coordinate space
  let targetZoom: number;
  let targetX: number;
  let targetY: number;

  if (rawDynmapZoom >= 0) {
    const mapped = leafletTileToDynmapTile(coords, mapZoomOut);
    targetZoom = mapped.dynmapZoom;
    targetX = mapped.x;
    targetY = mapped.y;
  } else {
    // Leaflet zoom > mapZoomOut: subdivide native level-0 tile
    const nativeX = Math.floor(coords.x / stepAtNative);
    const nativeY = -Math.floor(coords.y / stepAtNative) || 0;
    targetZoom = 0;
    targetX = nativeX;
    targetY = nativeY;
  }

  let candidateZoom = targetZoom;
  let candidateX = targetX;
  let candidateY = targetY;

  while (candidateZoom <= mapZoomOut) {
    if (signal?.aborted) return null;
    const url = `/api/tiles/${encodeURIComponent(world)}/${encodeURIComponent(map)}/${candidateZoom}/${candidateX}/${candidateY}?t=${Math.floor(t)}`;
    const loaded = await fetchImageElement(url, signal);
    if (loaded) {
      if (rawDynmapZoom < 0) {
        const ancStep = tileStepForZoom(candidateZoom);
        const subPerNative = stepAtNative;
        const fracPerLeafletTile = 1 / (subPerNative * ancStep);
        const fx = (coords.x / subPerNative - candidateX) / ancStep;
        const fy = (candidateY + coords.y / subPerNative) / ancStep;
        return {
          img: loaded,
          crop: {
            sx: fx * DYNMAP_TILE_SIZE,
            sy: fy * DYNMAP_TILE_SIZE,
            sw: fracPerLeafletTile * DYNMAP_TILE_SIZE,
            sh: fracPerLeafletTile * DYNMAP_TILE_SIZE,
          },
        };
      }

      const crop =
        candidateZoom === targetZoom
          ? null
          : computeAncestorCropRect(
              { zoom: targetZoom, x: targetX, y: targetY },
              { zoom: candidateZoom, x: candidateX, y: candidateY }
            );
      return { img: loaded, crop };
    }

    if (candidateZoom >= mapZoomOut) break;
    const parent = getParentTile(candidateZoom, candidateX, candidateY);
    candidateZoom = parent.zoom;
    candidateX = parent.x;
    candidateY = parent.y;
  }

  return null;
}

function fetchImageElement(url: string, signal?: AbortSignal): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const img = new Image();
    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolve(null);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    img.onload = () => {
      cleanup();
      resolve(img);
    };
    img.onerror = () => {
      cleanup();
      resolve(null);
    };
    img.src = url;
  });
}
