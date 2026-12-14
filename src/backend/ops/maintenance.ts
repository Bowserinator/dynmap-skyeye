import fs from 'node:fs';
import path from 'node:path';
import type { DbConnection } from '../db/connection';
import type { TileRepository } from '../db/repositories/tiles';
import type { AppLogger } from '../logger';
import { resolveTileFilePath } from '../store/paths';

/**
 * Storage inspection, tile history pruning, WAL checkpointing, and database maintenance.
 */

export interface DiskUsageStats {
  totalBytes: number;
  fileCount: number;
}

export interface DbDiskUsageStats {
  dbPath: string;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  totalBytes: number;
}

export interface TilePruneReport {
  candidates: number;
  deletedRecords: number;
  removedFiles: number;
  freedBytes: number;
}

export function getDirectoryDiskUsage(dirPath: string): DiskUsageStats {
  const root = path.resolve(dirPath);
  if (!fs.existsSync(root)) {
    return { totalBytes: 0, fileCount: 0 };
  }

  let totalBytes = 0;
  let fileCount = 0;
  const stack: string[] = [root];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          totalBytes += fs.statSync(fullPath).size;
          fileCount += 1;
        } catch {
          // ignore file removed during scan
        }
      }
    }
  }

  return { totalBytes, fileCount };
}

function safeFileSize(filePath: string): number {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  } catch {
    return 0;
  }
}

export function getDbDiskUsage(dbPath: string): DbDiskUsageStats {
  const dbBytes = safeFileSize(dbPath);
  const walBytes = safeFileSize(`${dbPath}-wal`);
  const shmBytes = safeFileSize(`${dbPath}-shm`);
  return {
    dbPath,
    dbBytes,
    walBytes,
    shmBytes,
    totalBytes: dbBytes + walBytes + shmBytes,
  };
}

const KNOWN_TILE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'avif'];

export class MaintenanceManager {
  private readonly conn: DbConnection;
  private readonly tileRepo: TileRepository;
  private readonly imageBasePath: string;
  private readonly storageExtHint?: string;
  private readonly logger?: AppLogger;

  constructor(deps: {
    conn: DbConnection;
    tileRepo: TileRepository;
    imageBasePath: string;
    storageExtHint?: string;
    logger?: AppLogger;
  }) {
    this.conn = deps.conn;
    this.tileRepo = deps.tileRepo;
    this.imageBasePath = path.resolve(deps.imageBasePath);
    this.storageExtHint = deps.storageExtHint;
    this.logger = deps.logger;
  }

  pruneTileRecords(options: {
    keepLatestVersions?: number;
    maxAgeMs?: number;
    now?: number;
    dryRun?: boolean;
  }): TilePruneReport {
    const now = options.now ?? Date.now();
    const olderThanMs =
      options.maxAgeMs !== undefined ? now - Math.max(0, options.maxAgeMs) : undefined;
    const candidates = this.tileRepo.listPrunableRecords({
      keepLatestVersions: options.keepLatestVersions,
      olderThanMs,
    });

    if (candidates.length === 0 || options.dryRun) {
      return {
        candidates: candidates.length,
        deletedRecords: 0,
        removedFiles: 0,
        freedBytes: 0,
      };
    }

    const exts = Array.from(
      new Set([...(this.storageExtHint ? [this.storageExtHint] : []), ...KNOWN_TILE_EXTS])
    );

    let removedFiles = 0;
    let freedBytes = 0;
    const recordIds: number[] = [];

    for (const row of candidates) {
      recordIds.push(row.record_id);
      for (const ext of exts) {
        const filePath = resolveTileFilePath(this.imageBasePath, {
          world: row.world,
          map: row.map,
          zoom: row.zoom,
          x: row.x,
          y: row.y,
          recordId: row.record_id,
          ext,
        });
        if (fs.existsSync(filePath)) {
          try {
            const size = fs.statSync(filePath).size;
            fs.unlinkSync(filePath);
            removedFiles += 1;
            freedBytes += size;
          } catch {
            // ignore concurrent removal
          }
          break;
        }
      }
    }

    const deletedRecords = this.tileRepo.deleteRecordsByIds(recordIds);
    this.logger?.info(
      { candidates: candidates.length, deletedRecords, removedFiles, freedBytes },
      'Pruned old tile versions'
    );

    return {
      candidates: candidates.length,
      deletedRecords,
      removedFiles,
      freedBytes,
    };
  }

  checkpointWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'TRUNCATE'): unknown {
    return this.conn.db.pragma(`wal_checkpoint(${mode})`);
  }

  vacuumDatabase(): void {
    this.conn.db.exec('VACUUM');
    this.logger?.info('Completed SQLite VACUUM maintenance');
  }
}
