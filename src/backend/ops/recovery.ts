import fs from 'node:fs';
import path from 'node:path';
import type { ControlRepository } from '../db/repositories/control';
import type { PlayerRepository } from '../db/repositories/players';
import type { WorldStateRepository } from '../db/repositories/worldState';
import type { AppLogger } from '../logger';

/**
 * Startup recovery helpers: discard partial atomic write temp files, close dangling sessions, and inspect persisted cursors.
 */

export interface StartupRecoveryReport {
  tempFilesRemoved: number;
  danglingSessionsClosed: number;
  resumedCursors: Record<string, number>;
}

const TMP_FILE_RE = /\.tmp\.\d+\.[0-9a-f]{8}$/;

export function cleanupPartialTempFiles(imageBasePath: string): string[] {
  const root = path.resolve(imageBasePath);
  if (!fs.existsSync(root)) return [];

  const removed: string[] = [];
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
      } else if (entry.isFile() && TMP_FILE_RE.test(entry.name)) {
        try {
          fs.unlinkSync(fullPath);
          removed.push(fullPath);
        } catch {
          // ignore unremovable transient files
        }
      }
    }
  }

  return removed;
}

export function recoverRuntimeState(deps: {
  controlRepo: ControlRepository;
  playerRepo: PlayerRepository;
  worldStateRepo: WorldStateRepository;
  imageBasePath: string;
  now?: number;
  logger?: AppLogger;
}): StartupRecoveryReport {
  const now = deps.now ?? Date.now();
  const removedFiles = cleanupPartialTempFiles(deps.imageBasePath);

  const latestWorld = deps.worldStateRepo.getLatest();
  const fallbackEnd = latestWorld?.ts ?? now;
  const danglingSessionsClosed = deps.playerRepo.recoverDanglingSessions(fallbackEnd);

  const cursors = deps.controlRepo.listAllCursors();
  const resumedCursors: Record<string, number> = {};
  for (const row of cursors) {
    resumedCursors[row.world] = row.cursor_ms;
  }

  const report: StartupRecoveryReport = {
    tempFilesRemoved: removedFiles.length,
    danglingSessionsClosed,
    resumedCursors,
  };

  if (report.tempFilesRemoved > 0 || report.danglingSessionsClosed > 0) {
    deps.logger?.info(report, 'Startup recovery cleaned partial state');
  }

  return report;
}
