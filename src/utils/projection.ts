import { snapTileCoord, snapTileYCoord, tileStepForZoom } from './tiles';

/**
 * Pure Dynmap map projection math built from `worldtomap` and `maptoworld` 3x3 matrices.
 */

export const DYNMAP_TILE_SIZE = 128;
export const DEFAULT_SEALEVEL = 64;

export type Matrix3x3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number
];

export interface MapProjectionConfig {
  worldtomap: Matrix3x3 | readonly number[];
  maptoworld: Matrix3x3 | readonly number[];
  tileSize?: number;
  /**
   * Default Minecraft altitude range used when projecting isometric tiles to world bounds.
   */
  defaultMinY?: number;
  defaultMaxY?: number;
}

export interface WorldPoint {
  x: number;
  y: number;
  z: number;
}

export interface MapPoint {
  u: number; // pixel X
  v: number; // pixel Y
  depth: number;
}

export interface WorldBoundingBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function assertMatrix(m: readonly number[], name: string): Matrix3x3 {
  if (m.length !== 9 || m.some((n) => !Number.isFinite(n))) {
    throw new Error(`${name} must be a finite 9-element 3x3 matrix`);
  }
  return m as unknown as Matrix3x3;
}

export class DynmapProjection {
  readonly worldToMapMatrix: Matrix3x3;
  readonly mapToWorldMatrix: Matrix3x3;
  readonly tileSize: number;
  readonly defaultMinY: number;
  readonly defaultMaxY: number;

  constructor(config: MapProjectionConfig) {
    this.worldToMapMatrix = assertMatrix(config.worldtomap, 'worldtomap');
    this.mapToWorldMatrix = assertMatrix(config.maptoworld, 'maptoworld');
    this.tileSize = config.tileSize ?? DYNMAP_TILE_SIZE;
    this.defaultMinY = config.defaultMinY ?? -64;
    this.defaultMaxY = config.defaultMaxY ?? 320;
  }

  worldToMap(x: number, y: number, z: number): MapPoint {
    const m = this.worldToMapMatrix;
    return {
      u: m[0] * x + m[1] * y + m[2] * z,
      v: m[3] * x + m[4] * y + m[5] * z,
      depth: m[6] * x + m[7] * y + m[8] * z,
    };
  }

  mapToWorld(u: number, v: number, depth = 64): WorldPoint {
    const w = this.mapToWorldMatrix;
    return {
      x: w[0] * u + w[1] * v + w[2] * depth,
      y: w[3] * u + w[4] * v + w[5] * depth,
      z: w[6] * u + w[7] * v + w[8] * depth,
    };
  }

  /**
   * Project map pixels (u, v) at a fixed world altitude `y` back into world (x, y, z).
   * Solves y = w[3]*u + w[4]*v + w[5]*depth for `depth` whenever w[5] != 0.
   */
  mapPixelAtWorldY(u: number, v: number, targetY: number): WorldPoint {
    const w = this.mapToWorldMatrix;
    const wyCoeff = w[5];
    if (Math.abs(wyCoeff) < 1e-9) {
      return this.mapToWorld(u, v, targetY);
    }
    const depth = (targetY - w[3] * u - w[4] * v) / wyCoeff;
    return {
      x: w[0] * u + w[1] * v + w[2] * depth,
      y: targetY,
      z: w[6] * u + w[7] * v + w[8] * depth,
    };
  }

  /**
   * Compute the world footprint vertices of a tile across [minY, maxY].
   * For flat maps, minY and maxY yield identical (x, z) corners.
   * For isometric maps, evaluating both minY and maxY captures terrain height skew.
   */
  tileWorldFootprint(
    tileX: number,
    tileY: number,
    zoom: number,
    options?: { minY?: number; maxY?: number }
  ): WorldPoint[] {
    const minY = options?.minY ?? this.defaultMinY;
    const maxY = options?.maxY ?? this.defaultMaxY;
    const step = tileStepForZoom(zoom);
    const u0 = tileX * this.tileSize;
    const u1 = (tileX + step) * this.tileSize;
    const v0 = (tileY + 1 - step) * this.tileSize;
    const v1 = (tileY + 1) * this.tileSize;

    const corners: Array<[number, number]> = [
      [u0, v0],
      [u1, v0],
      [u1, v1],
      [u0, v1],
    ];

    const points: WorldPoint[] = [];
    for (const [u, v] of corners) {
      points.push(this.mapPixelAtWorldY(u, v, minY));
    }
    if (maxY !== minY) {
      for (const [u, v] of corners) {
        points.push(this.mapPixelAtWorldY(u, v, maxY));
      }
    }
    return points;
  }

  /**
   * Axis-aligned world XZ bounding box of a tile (conservative across minY..maxY for iso maps).
   */
  tileWorldBoundingBox(
    tileX: number,
    tileY: number,
    zoom: number,
    options?: { minY?: number; maxY?: number }
  ): WorldBoundingBox {
    const pts = this.tileWorldFootprint(tileX, tileY, zoom, options);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }

    return { minX, maxX, minZ, maxZ };
  }

  /**
   * Compute all snapped tile coordinates at `zoom` covering a world XZ bounding box.
   */
  tilesCoveringWorldBox(box: WorldBoundingBox, zoom: number, yRange?: { minY?: number; maxY?: number }): Array<{ x: number; y: number }> {
    const minY = yRange?.minY ?? this.defaultMinY;
    const maxY = yRange?.maxY ?? this.defaultMaxY;
    const sampleY = [minY, maxY];
    const xs = [box.minX, box.maxX];
    const zs = [box.minZ, box.maxZ];

    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;

    for (const x of xs) {
      for (const y of sampleY) {
        for (const z of zs) {
          const mp = this.worldToMap(x, y, z);
          if (mp.u < minU) minU = mp.u;
          if (mp.u > maxU) maxU = mp.u;
          if (mp.v < minV) minV = mp.v;
          if (mp.v > maxV) maxV = mp.v;
        }
      }
    }

    const step = tileStepForZoom(zoom);
    const startTX = snapTileCoord(Math.floor(minU / this.tileSize), zoom);
    const endTX = snapTileCoord(Math.floor(maxU / this.tileSize), zoom);
    const startTY = snapTileYCoord(Math.floor(minV / this.tileSize), zoom);
    const endTY = snapTileYCoord(Math.floor(maxV / this.tileSize), zoom);

    const out: Array<{ x: number; y: number }> = [];
    for (let tx = startTX; tx <= endTX; tx += step) {
      for (let ty = startTY; ty <= endTY; ty += step) {
        out.push({ x: tx, y: ty });
      }
    }
    return out;
  }
}
