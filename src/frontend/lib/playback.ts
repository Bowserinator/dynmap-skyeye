import { clamp } from '../../utils/math';
import type { HeatmapCellItem, PlayerTracePoint, PlayerTrackItem } from '../types';

/**
 * Pure playback calculations for timelapse, player tracing, and cumulative heatmaps.
 */

export const PLAYBACK_SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2, 4] as const;
export const PLAYBACK_SKIP_SEC = 5;
export const DEFAULT_OUTPUT_DURATION_SEC = 60;
export const MAX_OUTPUT_DURATION_SEC = 24 * 3_600;
export const PLAYBACK_FPS = 30;
export const HEATMAP_BASE_CELL_SIZE = 4;
export const HEATMAP_RESOLUTION_STEPS = [128, 96, 64, 48, 32, 24, 16, 8, 4] as const;
export const DEFAULT_HEATMAP_RESOLUTION = 16;
export const DEFAULT_HEATMAP_BG_OPACITY = 0.2;

const MOVE_EPSILON = 0.01;

const HEATMAP_STOPS: ReadonlyArray<[number, [number, number, number]]> = [
  [0.0, [68, 1, 84]],
  [0.25, [59, 82, 139]],
  [0.5, [33, 145, 140]],
  [0.75, [94, 201, 98]],
  [1.0, [253, 231, 37]],
];

/** Parses `[HH:]MM:SS` into seconds, or null when invalid or out of range. */
export function parseOutputDuration(raw: string): number | null {
  const parts = raw.trim().split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((part) => /^\d{1,2}$/.test(part))) return null;
  const nums = parts.map(Number);
  const seconds = nums[nums.length - 1];
  const minutes = nums[nums.length - 2];
  const hours = nums.length === 3 ? nums[0] : 0;
  if (seconds >= 60 || (nums.length === 3 && minutes >= 60)) return null;
  const total = hours * 3_600 + minutes * 60 + seconds;
  if (total < 1 || total > MAX_OUTPUT_DURATION_SEC) return null;
  return total;
}

export function formatOutputDuration(totalSec: number): string {
  const total = Math.max(0, Math.floor(totalSec));
  const hours = Math.floor(total / 3_600);
  const mins = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function playbackFrameCount(durationSec: number): number {
  return Math.max(1, Math.round(durationSec * PLAYBACK_FPS));
}

/** Index of the movement step shown at `elapsedSec` when steps are spread evenly over the duration. */
export function stepIndexAtElapsed(elapsedSec: number, durationSec: number, stepCount: number): number {
  if (stepCount <= 0) return 0;
  const frac = durationSec > 0 ? clamp(elapsedSec / durationSec, 0, 1) : 1;
  return clamp(Math.floor(frac * stepCount), 0, stepCount - 1);
}

export function elapsedAtStepIndex(index: number, durationSec: number, stepCount: number): number {
  if (stepCount <= 0) return 0;
  return clamp((index / stepCount) * durationSec, 0, durationSec);
}

export function extractMovementEvents(points: PlayerTracePoint[]): PlayerTracePoint[] {
  const events: PlayerTracePoint[] = [];
  for (const pt of points) {
    const prev = events[events.length - 1];
    if (
      !prev ||
      prev.world !== pt.world ||
      Math.abs(pt.x - prev.x) > MOVE_EPSILON ||
      Math.abs(pt.y - prev.y) > MOVE_EPSILON ||
      Math.abs(pt.z - prev.z) > MOVE_EPSILON
    ) {
      events.push(pt);
    }
  }
  return events;
}

export function findTracePointAtOrBefore(
  points: PlayerTracePoint[],
  ts: number
): PlayerTracePoint | null {
  if (points.length === 0) return null;
  let lo = 0;
  let hi = points.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].ts <= ts) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? points[best] : points[0];
}

export function buildPersistentWorldTrack(
  points: PlayerTracePoint[],
  world: string,
  currentTs: number,
  playerId: number,
  playerName: string
): PlayerTrackItem | null {
  const worldPoints: PlayerTrackItem['points'] = [];
  let sawOtherWorld = false;

  for (const pt of points) {
    if (pt.ts > currentTs) break;
    if (pt.world !== world) {
      if (worldPoints.length > 0) sawOtherWorld = true;
      continue;
    }
    worldPoints.push({
      ts: pt.ts,
      x: pt.x,
      y: pt.y,
      z: pt.z,
      health: pt.health,
      armor: pt.armor,
      gapBefore: sawOtherWorld || undefined,
    });
    sawOtherWorld = false;
  }

  if (worldPoints.length < 2) return null;
  return { playerId, name: playerName, points: worldPoints };
}

export function buildCumulativeHeatmapCells(
  frames: Array<[number, number, number, number]>,
  baseCellSize: number,
  upToFrame: number,
  targetCellSize: number
): HeatmapCellItem[] {
  const safeTarget = Math.max(baseCellSize, Math.floor(targetCellSize));
  const counts = new Map<string, { cellX: number; cellZ: number; count: number }>();

  for (let i = 0; i < frames.length; i += 1) {
    const [frameIdx, bx, bz, count] = frames[i];
    if (frameIdx > upToFrame) break;
    const cellX =
      safeTarget === baseCellSize ? bx : Math.floor((bx * baseCellSize) / safeTarget);
    const cellZ =
      safeTarget === baseCellSize ? bz : Math.floor((bz * baseCellSize) / safeTarget);
    const key = `${cellX}:${cellZ}`;
    const prev = counts.get(key);
    if (prev) {
      prev.count += count;
    } else {
      counts.set(key, { cellX, cellZ, count });
    }
  }

  const out: HeatmapCellItem[] = [];
  for (const c of counts.values()) {
    out.push({
      cellX: c.cellX,
      cellZ: c.cellZ,
      x: (c.cellX + 0.5) * safeTarget,
      z: (c.cellZ + 0.5) * safeTarget,
      count: c.count,
    });
  }
  return out;
}

export function heatmapGradientColor(intensity: number): string {
  const t = clamp(intensity, 0, 1);
  for (let i = 1; i < HEATMAP_STOPS.length; i += 1) {
    const [t0, c0] = HEATMAP_STOPS[i - 1];
    const [t1, c1] = HEATMAP_STOPS[i];
    if (t <= t1) {
      const f = (t - t0) / Math.max(1e-6, t1 - t0);
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * f);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * f);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  return 'rgb(253, 231, 37)';
}

export function formatPlaybackClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
