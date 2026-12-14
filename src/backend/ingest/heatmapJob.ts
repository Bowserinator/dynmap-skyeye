import type { DbConnection } from '../db/connection';
import type { HeatmapRepository } from '../db/repositories/heatmap';
import type { PlayerRepository } from '../db/repositories/players';
import type { AppLogger } from '../logger';
import { decodeTrackChunk } from '../store/trackCodec';

/**
 * Fold completed player track chunks into hourly heat deltas and daily checkpoints.
 */

export const HEAT_BUCKET_MS = 3_600_000;
export const HEAT_CHECKPOINT_MS = 86_400_000;
export const DEFAULT_HEAT_CELL_SIZE = 16;

export interface HeatmapPoint {
  cellX: number;
  cellZ: number;
  x: number;
  z: number;
  count: number;
}

export interface HeatmapQueryResult {
  world: string;
  t: number;
  bucketAt: number;
  cellSize: number;
  cells: HeatmapPoint[];
}

export class HeatmapAggregator {
  private readonly conn: DbConnection;
  private readonly playerRepo: PlayerRepository;
  private readonly heatmapRepo: HeatmapRepository;
  private readonly baseCellSize: number;
  private readonly maxCacheEntries: number;
  private readonly logger?: AppLogger;
  private readonly cache = new Map<string, HeatmapQueryResult>();

  constructor(deps: {
    conn: DbConnection;
    playerRepo: PlayerRepository;
    heatmapRepo: HeatmapRepository;
    baseCellSize?: number;
    maxCacheEntries?: number;
    logger?: AppLogger;
  }) {
    this.conn = deps.conn;
    this.playerRepo = deps.playerRepo;
    this.heatmapRepo = deps.heatmapRepo;
    this.baseCellSize = Math.max(1, Math.floor(deps.baseCellSize ?? DEFAULT_HEAT_CELL_SIZE));
    this.maxCacheEntries = deps.maxCacheEntries ?? 128;
    this.logger = deps.logger;
  }

  runBackfill(now: number = Date.now()): { chunksFolded: number; checkpointsBuilt: number } {
    const chunksFolded = this.foldPendingChunks(now);
    const checkpointsBuilt = this.rollupCheckpoints(now);
    return { chunksFolded, checkpointsBuilt };
  }

  foldPendingChunks(now: number = Date.now(), batchSize = 500): number {
    let totalFolded = 0;

    while (true) {
      const lastChunkId = this.heatmapRepo.getLastProcessedChunkId();
      const chunks = this.playerRepo.listUnprocessedChunks(lastChunkId, batchSize);
      if (chunks.length === 0) break;

      const dirtyWorlds = new Map<string, number>();

      this.conn.transaction(() => {
        const deltaMap = new Map<
          string,
          { world: string; bucketStart: number; cellX: number; cellZ: number; delta: number }
        >();
        let maxChunkId = lastChunkId;

        for (const chunk of chunks) {
          if (chunk.chunk_id > maxChunkId) maxChunkId = chunk.chunk_id;
          const samples = decodeTrackChunk(chunk.blob);

          for (const sample of samples) {
            const bucketStart = Math.floor(sample.ts / HEAT_BUCKET_MS) * HEAT_BUCKET_MS;
            const cellX = Math.floor(sample.x / this.baseCellSize);
            const cellZ = Math.floor(sample.z / this.baseCellSize);
            const key = `${chunk.world}\0${bucketStart}\0${cellX}\0${cellZ}`;

            const existing = deltaMap.get(key);
            if (existing) {
              existing.delta += 1;
            } else {
              deltaMap.set(key, {
                world: chunk.world,
                bucketStart,
                cellX,
                cellZ,
                delta: 1,
              });
            }

            const prevMin = dirtyWorlds.get(chunk.world);
            if (prevMin === undefined || bucketStart < prevMin) {
              dirtyWorlds.set(chunk.world, bucketStart);
            }
          }
        }

        for (const entry of deltaMap.values()) {
          this.heatmapRepo.addDelta(
            entry.world,
            entry.bucketStart,
            entry.cellX,
            entry.cellZ,
            entry.delta
          );
        }

        for (const [world, earliestBucket] of dirtyWorlds.entries()) {
          const watermark = this.heatmapRepo.getCheckpointWatermark(world);
          if (watermark !== null && earliestBucket <= watermark) {
            this.conn.db
              .prepare('DELETE FROM heat_checkpoint WHERE world = ? AND as_of >= ?')
              .run(world, earliestBucket);
          }
        }

        this.heatmapRepo.setLastProcessedChunkId(maxChunkId, now);
      });

      totalFolded += chunks.length;
      if (chunks.length < batchSize) break;
    }

    if (totalFolded > 0) {
      this.cache.clear();
      this.logger?.debug({ totalFolded }, 'Folded player track chunks into heat_delta');
    }

    return totalFolded;
  }

  rollupCheckpoints(now: number = Date.now()): number {
    const latestCompleteDayEnd = Math.floor(now / HEAT_CHECKPOINT_MS) * HEAT_CHECKPOINT_MS - 1;
    if (latestCompleteDayEnd < 0) return 0;

    let createdCount = 0;
    const worlds = this.heatmapRepo.listWorldsWithDeltas();

    for (const world of worlds) {
      const range = this.heatmapRepo.getDeltaTimeRange(world);
      if (range.minBucket === null || range.maxBucket === null) continue;

      const watermark = this.heatmapRepo.getCheckpointWatermark(world);
      let nextBoundary =
        watermark !== null
          ? watermark + HEAT_CHECKPOINT_MS
          : Math.floor(range.minBucket / HEAT_CHECKPOINT_MS) * HEAT_CHECKPOINT_MS +
            HEAT_CHECKPOINT_MS -
            1;

      const targetLimit = Math.min(
        latestCompleteDayEnd,
        Math.floor(range.maxBucket / HEAT_CHECKPOINT_MS) * HEAT_CHECKPOINT_MS +
          HEAT_CHECKPOINT_MS -
          1
      );

      while (nextBoundary <= targetLimit) {
        const totals = this.heatmapRepo.queryHeatAt(world, nextBoundary);
        this.conn.transaction(() => {
          for (const cell of totals) {
            this.heatmapRepo.upsertCheckpoint(
              world,
              nextBoundary,
              cell.cell_x,
              cell.cell_z,
              cell.count
            );
          }
        });
        createdCount += 1;
        nextBoundary += HEAT_CHECKPOINT_MS;
      }
    }

    if (createdCount > 0) {
      this.cache.clear();
    }
    return createdCount;
  }

  getHeatmap(
    world: string,
    t: number,
    cellSize: number = this.baseCellSize
  ): HeatmapQueryResult {
    const safeCellSize = Math.max(this.baseCellSize, Math.floor(cellSize));
    const bucketAt = Math.floor(t / HEAT_BUCKET_MS) * HEAT_BUCKET_MS + (HEAT_BUCKET_MS - 1);
    const cacheKey = `${world}\0${bucketAt}\0${safeCellSize}`;

    const cached = this.cache.get(cacheKey);
    if (cached) {
      return { ...cached, t };
    }

    const rawCells = this.heatmapRepo.queryHeatAt(world, bucketAt);
    let cells: HeatmapPoint[];

    if (safeCellSize === this.baseCellSize) {
      cells = rawCells.map((c) => ({
        cellX: c.cell_x,
        cellZ: c.cell_z,
        x: (c.cell_x + 0.5) * safeCellSize,
        z: (c.cell_z + 0.5) * safeCellSize,
        count: c.count,
      }));
    } else {
      const rebinned = new Map<string, { cellX: number; cellZ: number; count: number }>();
      for (const c of rawCells) {
        const blockX = c.cell_x * this.baseCellSize;
        const blockZ = c.cell_z * this.baseCellSize;
        const rx = Math.floor(blockX / safeCellSize);
        const rz = Math.floor(blockZ / safeCellSize);
        const key = `${rx}:${rz}`;
        const prev = rebinned.get(key);
        if (prev) {
          prev.count += c.count;
        } else {
          rebinned.set(key, { cellX: rx, cellZ: rz, count: c.count });
        }
      }
      cells = Array.from(rebinned.values()).map((c) => ({
        cellX: c.cellX,
        cellZ: c.cellZ,
        x: (c.cellX + 0.5) * safeCellSize,
        z: (c.cellZ + 0.5) * safeCellSize,
        count: c.count,
      }));
    }

    const result: HeatmapQueryResult = {
      world,
      t,
      bucketAt,
      cellSize: safeCellSize,
      cells,
    };

    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(cacheKey, result);
    return result;
  }

}
