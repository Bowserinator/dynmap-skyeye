import type { DynmapProjection, WorldBoundingBox } from '../../utils/projection';
import { DynmapProjection as Projection } from '../../utils/projection';
import { getChildTiles, parseTileRelativePath } from '../../utils/tiles';
import type { SkyeyeConfig } from '../config/schema';
import { isMap3d, resolveMinZ, type TileTier } from '../config/tileZoom';
import type { EntityRepository } from '../db/repositories/entities';
import type { TileRepository, TileStateRow } from '../db/repositories/tiles';
import type { DynmapApiClient } from '../dynmap/client';
import type { DynmapMapConfig, DynmapWorldConfig } from '../dynmap/schemas';
import { HttpRequestError } from '../http/client';
import type { ClaimSpatialIndex } from '../index/claimIndex';
import type { AppLogger } from '../logger';
import type { TileWriter } from '../store/tileWriter';

/**
 * Tile discovery, level-rule zoom pruning, and change-detection ingestion.
 */

export interface DirtyTileTask {
  world: string;
  map: string;
  zoom: number;
  x: number;
  y: number;
  eventTs?: number;
  forceReprobe?: boolean;
}

export interface TileSweepStats {
  world: string;
  map: string;
  probed: number;
  fetched: number;
  recordsInserted: number;
  unchanged: number;
  missing: number;
  errors: number;
}

interface ProbeQueueItem {
  zoom: number;
  x: number;
  y: number;
  forceReprobe: boolean;
  eventTs?: number;
}

export interface QueuedTileItem {
  source: 'dirty_event' | 'sweep';
  world: string;
  map: string;
  zoom: number;
  x: number;
  y: number;
  reason: string;
  forceReprobe: boolean;
  eventTs?: number;
}

export interface ActiveSweepSummary {
  world: string;
  map: string;
  reason: string;
  startedAt: number;
  pendingCount: number;
  currentTile: { zoom: number; x: number; y: number } | null;
  stats: TileSweepStats;
}

export interface TileQueueSnapshot {
  capturedAt: number;
  dirtyQueueCount: number;
  activeSweepCount: number;
  discoveredMaps: string[];
  fullSweepNeededWorlds: string[];
  pendingClaimReevalWorlds: string[];
  activeSweeps: ActiveSweepSummary[];
  queuedTiles: QueuedTileItem[];
  queuedTilesTruncated: boolean;
}

export interface QueuedTileCoords {
  capturedAt: number;
  tiles: Array<[zoom: number, x: number, y: number]>;
  total: number;
  truncated: boolean;
}

interface ProbeFilter {
  now: number;
  tierFilter?: 'all' | 'wilderness' | 'claimed';
  respectCadence?: boolean;
}

interface ActiveSweepState {
  id: number;
  world: string;
  map: string;
  reason: string;
  startedAt: number;
  queue: ProbeQueueItem[];
  currentTile: ProbeQueueItem | null;
  stats: TileSweepStats;
  filter: ProbeFilter;
}

const EVENT_CLOCK_SKEW_MS = 5_000;

function tileKey(world: string, map: string, zoom: number, x: number, y: number): string {
  return `${world}\0${map}\0${zoom}\0${x}\0${y}`;
}

function resolveChangedAt(
  observedAt: number,
  eventTs?: number,
  lastModifiedHeader?: string | null
): number {
  if (eventTs !== undefined && Number.isFinite(eventTs)) {
    return eventTs;
  }
  if (lastModifiedHeader) {
    const parsed = Date.parse(lastModifiedHeader);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return observedAt;
}

export class TileIngestor {
  private readonly config: SkyeyeConfig;
  private readonly dynmap: DynmapApiClient;
  private readonly tileRepo: TileRepository;
  private readonly entityRepo: EntityRepository;
  private readonly tileWriter: TileWriter;
  private readonly claimIndex: ClaimSpatialIndex;
  private readonly logger?: AppLogger;

  private readonly worldConfigs = new Map<string, DynmapWorldConfig>();
  private readonly projections = new Map<string, DynmapProjection>();
  private readonly maps3d = new Set<string>();
  private readonly dirtyQueue = new Map<string, DirtyTileTask>();
  private readonly fullSweepNeeded = new Set<string>();
  private readonly discoveredMaps = new Set<string>();
  private readonly pendingClaimReeval = new Set<string>();
  private readonly activeSweeps = new Map<number, ActiveSweepState>();
  private nextSweepId = 1;

  constructor(deps: {
    config: SkyeyeConfig;
    dynmap: DynmapApiClient;
    tileRepo: TileRepository;
    entityRepo: EntityRepository;
    tileWriter: TileWriter;
    claimIndex: ClaimSpatialIndex;
    logger?: AppLogger;
  }) {
    this.config = deps.config;
    this.dynmap = deps.dynmap;
    this.tileRepo = deps.tileRepo;
    this.entityRepo = deps.entityRepo;
    this.tileWriter = deps.tileWriter;
    this.claimIndex = deps.claimIndex;
    this.logger = deps.logger;
  }

  setWorldPlans(plans: Array<{ world: DynmapWorldConfig; enabledMaps: string[] }>): void {
    this.worldConfigs.clear();
    this.projections.clear();
    this.maps3d.clear();
    for (const plan of plans) {
      this.worldConfigs.set(plan.world.name, plan.world);
      for (const map of plan.world.maps) {
        if (!plan.enabledMaps.includes(map.name)) continue;
        if (isMap3d(map)) this.maps3d.add(`${plan.world.name}/${map.name}`);
        this.projections.set(
          `${plan.world.name}/${map.name}`,
          new Projection({
            worldtomap: map.worldtomap,
            maptoworld: map.maptoworld,
          })
        );
      }
    }
  }

  notifyCursorGap(world: string, gapMs: number): void {
    if (gapMs > this.config.tiles.updates_retention) {
      this.fullSweepNeeded.add(world);
      this.logger?.info(
        { world, gapMs, retentionMs: this.config.tiles.updates_retention },
        'Tile cursor gap exceeded retention; scheduling full sweep'
      );
    }
  }

  enqueueTileEvent(world: string, tilePath: string, eventTs: number): boolean {
    if (this.config.tiles.change_detection === 'head' || this.config.tiles.change_detection === 'hash') {
      return false;
    }

    let parsed;
    try {
      parsed = parseTileRelativePath(tilePath);
    } catch {
      return false;
    }

    const worldCfg = this.worldConfigs.get(world);
    if (!worldCfg) return false;
    const mapCfg = worldCfg.maps.find((m) => m.prefix === parsed.prefix);
    if (!mapCfg) return false;
    if (!this.projections.has(`${world}/${mapCfg.name}`)) return false;

    const minZoom = this.getAllowedMinZoom(world, mapCfg.name, parsed.zoom, parsed.x, parsed.y);
    if (parsed.zoom < minZoom) {
      return false;
    }

    if (this.isEventCovered(world, mapCfg.name, parsed.zoom, parsed.x, parsed.y, eventTs)) {
      return false;
    }

    const key = tileKey(world, mapCfg.name, parsed.zoom, parsed.x, parsed.y);
    this.dirtyQueue.set(key, {
      world,
      map: mapCfg.name,
      zoom: parsed.zoom,
      x: parsed.x,
      y: parsed.y,
      eventTs,
      forceReprobe: true,
    });
    return true;
  }

  onClaimsChanged(world: string): void {
    this.pendingClaimReeval.add(world);
  }

  private isEventCovered(
    world: string,
    map: string,
    zoom: number,
    x: number,
    y: number,
    eventTs: number | undefined
  ): boolean {
    if (eventTs === undefined || !Number.isFinite(eventTs)) return false;
    const state = this.tileRepo.getTileState(world, map, zoom, x, y);
    if (!state || state.exists !== 1) return false;
    if (!this.tileRepo.getLatestRecord(world, map, zoom, x, y)) return false;

    const lastModified = state.last_modified ? Date.parse(state.last_modified) : Number.NaN;
    const seenUpTo = Math.max(
      Number.isFinite(lastModified) ? lastModified : -Infinity,
      state.last_checked - EVENT_CLOCK_SKEW_MS
    );
    return seenUpTo >= eventTs;
  }

  getDirtyQueueSize(): number {
    return this.dirtyQueue.size;
  }

  getQueueSnapshot(limit = 500): TileQueueSnapshot {
    const capped = Math.max(1, Math.min(2000, Math.floor(limit)));
    const queuedTiles: QueuedTileItem[] = [];
    let totalQueued = this.dirtyQueue.size;

    for (const task of this.dirtyQueue.values()) {
      if (queuedTiles.length >= capped) break;
      queuedTiles.push({
        source: 'dirty_event',
        world: task.world,
        map: task.map,
        zoom: task.zoom,
        x: task.x,
        y: task.y,
        reason: 'dirty_event',
        forceReprobe: task.forceReprobe ?? true,
        eventTs: task.eventTs,
      });
    }

    const activeSweeps: ActiveSweepSummary[] = [];
    for (const sweep of this.activeSweeps.values()) {
      const pendingCount = (sweep.currentTile ? 1 : 0) + sweep.queue.length;
      totalQueued += pendingCount;
      activeSweeps.push({
        world: sweep.world,
        map: sweep.map,
        reason: sweep.reason,
        startedAt: sweep.startedAt,
        pendingCount,
        currentTile: sweep.currentTile
          ? { zoom: sweep.currentTile.zoom, x: sweep.currentTile.x, y: sweep.currentTile.y }
          : null,
        stats: { ...sweep.stats },
      });

      if (sweep.currentTile && queuedTiles.length < capped) {
        queuedTiles.push({
          source: 'sweep',
          world: sweep.world,
          map: sweep.map,
          zoom: sweep.currentTile.zoom,
          x: sweep.currentTile.x,
          y: sweep.currentTile.y,
          reason: sweep.reason,
          forceReprobe: sweep.currentTile.forceReprobe,
          eventTs: sweep.currentTile.eventTs,
        });
      }
      for (const item of sweep.queue) {
        if (queuedTiles.length >= capped) break;
        queuedTiles.push({
          source: 'sweep',
          world: sweep.world,
          map: sweep.map,
          zoom: item.zoom,
          x: item.x,
          y: item.y,
          reason: sweep.reason,
          forceReprobe: item.forceReprobe,
          eventTs: item.eventTs,
        });
      }
    }

    return {
      capturedAt: Date.now(),
      dirtyQueueCount: this.dirtyQueue.size,
      activeSweepCount: activeSweeps.length,
      discoveredMaps: Array.from(this.discoveredMaps).sort(),
      fullSweepNeededWorlds: Array.from(this.fullSweepNeeded).sort(),
      pendingClaimReevalWorlds: Array.from(this.pendingClaimReeval).sort(),
      activeSweeps,
      queuedTiles,
      queuedTilesTruncated: totalQueued > queuedTiles.length,
    };
  }

  getQueuedTileCoords(world: string, map: string, max = 20_000): QueuedTileCoords {
    const seen = new Set<string>();
    const tiles: Array<[number, number, number]> = [];
    const add = (zoom: number, x: number, y: number) => {
      const key = `${zoom}:${x}:${y}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (tiles.length < max) tiles.push([zoom, x, y]);
    };

    for (const task of this.dirtyQueue.values()) {
      if (task.world !== world || task.map !== map) continue;
      if (this.isEventCovered(world, map, task.zoom, task.x, task.y, task.eventTs)) continue;
      add(task.zoom, task.x, task.y);
    }
    for (const sweep of this.activeSweeps.values()) {
      if (sweep.world !== world || sweep.map !== map) continue;
      for (const item of [...(sweep.currentTile ? [sweep.currentTile] : []), ...sweep.queue]) {
        if (this.willProbe(sweep, item)) add(item.zoom, item.x, item.y);
      }
    }

    return { capturedAt: Date.now(), tiles, total: seen.size, truncated: seen.size > tiles.length };
  }

  getWorldBounds(world: string, mapName: string): WorldBoundingBox {
    const markerEntities = this.entityRepo.getCurrentlyOpen(world, ['markers']);
    const borderName = `_worldborder_${world}`;
    const border =
      markerEntities.find((e) => e.kind === 'area' && e.entity_key === borderName) ??
      markerEntities.find((e) => e.kind === 'area' && e.entity_key.startsWith('_worldborder_'));

    if (border) {
      return {
        minX: Math.min(border.min_x, border.max_x),
        maxX: Math.max(border.min_x, border.max_x),
        minZ: Math.min(border.min_z, border.max_z),
        maxZ: Math.max(border.min_z, border.max_z),
      };
    }

    const proj = this.projections.get(`${world}/${mapName}`);
    const knownTiles = this.tileRepo.listKnownTileCoords(world, mapName);
    if (proj && knownTiles.length > 0) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const tile of knownTiles) {
        const box = proj.tileWorldBoundingBox(tile.x, tile.y, tile.zoom);
        if (box.minX < minX) minX = box.minX;
        if (box.maxX > maxX) maxX = box.maxX;
        if (box.minZ < minZ) minZ = box.minZ;
        if (box.maxZ > maxZ) maxZ = box.maxZ;
      }
      if (Number.isFinite(minX)) {
        return { minX, maxX, minZ, maxZ };
      }
    }

    const center = this.worldConfigs.get(world)?.center;
    const cx = center?.x ?? 0;
    const cz = center?.z ?? 0;
    return {
      minX: cx - 512,
      maxX: cx + 512,
      minZ: cz - 512,
      maxZ: cz + 512,
    };
  }

  isTileNearClaim(world: string, mapName: string, zoom: number, x: number, y: number): boolean {
    const proj = this.projections.get(`${world}/${mapName}`);
    if (!proj) return false;
    const box = proj.tileWorldBoundingBox(x, y, zoom);
    return this.claimIndex.isNearClaim(world, box, this.config.tiles.blocks_from_claim_is_wilderness);
  }

  getAllowedMinZoom(
    world: string,
    mapName: string,
    zoom: number,
    x: number,
    y: number
  ): number {
    const tier: TileTier = this.isTileNearClaim(world, mapName, zoom, x, y)
      ? 'claimed'
      : 'wilderness';
    return this.resolveTierMinZ(world, mapName, tier);
  }

  private resolveTierMinZ(world: string, mapName: string, tier: TileTier): number {
    const key = `${world}/${mapName}`;
    return resolveMinZ(this.config.tiles, this.config.tiles.per_map[key], tier, this.maps3d.has(key));
  }

  async processDirtyQueue(options?: {
    world?: string;
    signal?: AbortSignal;
    now?: number;
  }): Promise<TileSweepStats[]> {
    const statsByMap = new Map<string, TileSweepStats>();
    const tasks = Array.from(this.dirtyQueue.entries()).filter(
      ([, task]) => !options?.world || task.world === options.world
    );

    for (const [key, task] of tasks) {
      if (options?.signal?.aborted) break;
      this.dirtyQueue.delete(key);

      const worldCfg = this.worldConfigs.get(task.world);
      const mapCfg = worldCfg?.maps.find((m) => m.name === task.map);
      if (!worldCfg || !mapCfg) continue;
      if (this.isEventCovered(task.world, task.map, task.zoom, task.x, task.y, task.eventTs)) continue;

      const mapKey = `${task.world}/${task.map}`;
      let stats = statsByMap.get(mapKey);
      if (!stats) {
        stats = {
          world: task.world,
          map: task.map,
          probed: 0,
          fetched: 0,
          recordsInserted: 0,
          unchanged: 0,
          missing: 0,
          errors: 0,
        };
        statsByMap.set(mapKey, stats);
      }

      const queue: ProbeQueueItem[] = [
        {
          zoom: task.zoom,
          x: task.x,
          y: task.y,
          forceReprobe: task.forceReprobe ?? true,
          eventTs: task.eventTs,
        },
      ];
      await this.runQueue(task.world, mapCfg, queue, stats, {
        signal: options?.signal,
        now: options?.now ?? Date.now(),
        allowHashOnly: this.config.tiles.change_detection === 'hash',
        reason: 'dirty_event',
      });
    }

    return Array.from(statsByMap.values());
  }

  async reevaluateClaimTiles(world: string, options?: { signal?: AbortSignal; now?: number }): Promise<TileSweepStats[]> {
    this.pendingClaimReeval.delete(world);
    const worldCfg = this.worldConfigs.get(world);
    if (!worldCfg) return [];

    const results: TileSweepStats[] = [];
    for (const mapCfg of worldCfg.maps) {
      if (!this.projections.has(`${world}/${mapCfg.name}`)) continue;

      const claimedMinZ = this.resolveTierMinZ(world, mapCfg.name, 'claimed');
      const existingStates = this.tileRepo.listTileStates(world, mapCfg.name);
      const stateByKey = new Map<string, TileStateRow>();
      for (const s of existingStates) {
        stateByKey.set(`${s.zoom}:${s.x}:${s.y}`, s);
      }

      const queue: ProbeQueueItem[] = [];
      const seen = new Set<string>();

      for (const state of existingStates) {
        if (state.exists !== 1 || state.zoom <= claimedMinZ) continue;
        for (const child of getChildTiles(state.zoom, state.x, state.y)) {
          const limit = this.getAllowedMinZoom(world, mapCfg.name, child.zoom, child.x, child.y);
          if (child.zoom < limit) continue;
          const childKey = `${child.zoom}:${child.x}:${child.y}`;
          if (seen.has(childKey)) continue;
          const childState = stateByKey.get(childKey);
          if (!childState) {
            seen.add(childKey);
            queue.push({ zoom: child.zoom, x: child.x, y: child.y, forceReprobe: false });
          }
        }
      }

      if (queue.length === 0) continue;

      const stats: TileSweepStats = {
        world,
        map: mapCfg.name,
        probed: 0,
        fetched: 0,
        recordsInserted: 0,
        unchanged: 0,
        missing: 0,
        errors: 0,
      };
      await this.runQueue(world, mapCfg, queue, stats, {
        signal: options?.signal,
        now: options?.now ?? Date.now(),
        allowHashOnly: this.config.tiles.change_detection === 'hash',
        reason: 'claim_reeval',
      });
      results.push(stats);
    }

    return results;
  }

  async sweepWorld(
    world: string,
    options?: {
      tier?: 'all' | 'wilderness' | 'claimed';
      force?: boolean;
      signal?: AbortSignal;
      now?: number;
    }
  ): Promise<TileSweepStats[]> {
    const worldCfg = this.worldConfigs.get(world);
    if (!worldCfg) return [];

    const now = options?.now ?? Date.now();
    const forceFull = options?.force === true || this.fullSweepNeeded.delete(world);
    const tier = options?.tier ?? 'all';
    const mode = this.config.tiles.change_detection;
    const statsList: TileSweepStats[] = [];

    for (const mapCfg of worldCfg.maps) {
      const mapKey = `${world}/${mapCfg.name}`;
      const proj = this.projections.get(mapKey);
      if (!proj) continue;

      const firstDiscovery = !this.discoveredMaps.has(mapKey);
      if (mode === 'events' && !firstDiscovery && !forceFull) {
        continue;
      }

      const stats: TileSweepStats = {
        world,
        map: mapCfg.name,
        probed: 0,
        fetched: 0,
        recordsInserted: 0,
        unchanged: 0,
        missing: 0,
        errors: 0,
      };

      const bounds = this.getWorldBounds(world, mapCfg.name);
      const roots = proj.tilesCoveringWorldBox(bounds, mapCfg.mapzoomout);
      const queue: ProbeQueueItem[] = roots.map((r) => ({
        zoom: mapCfg.mapzoomout,
        x: r.x,
        y: r.y,
        forceReprobe: false,
      }));

      await this.runQueue(world, mapCfg, queue, stats, {
        signal: options?.signal,
        now,
        allowHashOnly: mode === 'hash',
        tierFilter: firstDiscovery || forceFull ? 'all' : tier,
        respectCadence: !forceFull,
        reason: firstDiscovery ? 'first_discovery' : forceFull ? 'full_sweep' : `sweep_${tier}`,
      });

      this.discoveredMaps.add(mapKey);
      statsList.push(stats);
    }

    return statsList;
  }


  hasPendingClaimReeval(world: string): boolean {
    return this.pendingClaimReeval.has(world);
  }

  private isProbeDue(
    world: string,
    map: string,
    item: ProbeQueueItem,
    state: TileStateRow | null,
    filter: ProbeFilter
  ): boolean {
    const nearClaim = this.isTileNearClaim(world, map, item.zoom, item.x, item.y);
    const matchesTier =
      !filter.tierFilter ||
      filter.tierFilter === 'all' ||
      (filter.tierFilter === 'claimed' && nearClaim) ||
      (filter.tierFilter === 'wilderness' && !nearClaim);
    if (!matchesTier) return false;

    const cadenceMs = nearClaim
      ? this.config.sample_rate.claimed_world_tiles
      : this.config.sample_rate.wilderness_world_tiles;
    return !filter.respectCadence || !state || filter.now - state.last_checked >= cadenceMs;
  }

  private willProbe(sweep: ActiveSweepState, item: ProbeQueueItem): boolean {
    const state = this.tileRepo.getTileState(sweep.world, sweep.map, item.zoom, item.x, item.y);
    if (state && state.exists === 0 && !item.forceReprobe) return false;
    return this.isProbeDue(sweep.world, sweep.map, item, state, sweep.filter);
  }

  private async runQueue(
    world: string,
    mapCfg: DynmapMapConfig,
    queue: ProbeQueueItem[],
    stats: TileSweepStats,
    options: {
      signal?: AbortSignal;
      now: number;
      allowHashOnly: boolean;
      tierFilter?: 'all' | 'wilderness' | 'claimed';
      respectCadence?: boolean;
      reason?: string;
    }
  ): Promise<void> {
    const visited = new Set<string>();
    const sourceExt = mapCfg['image-format'] || 'jpg';
    const sweepId = this.nextSweepId++;
    const sweepState: ActiveSweepState = {
      id: sweepId,
      world,
      map: mapCfg.name,
      reason: options.reason ?? 'sweep',
      startedAt: Date.now(),
      queue,
      currentTile: null,
      stats,
      filter: {
        now: options.now,
        tierFilter: options.tierFilter,
        respectCadence: options.respectCadence,
      },
    };
    this.activeSweeps.set(sweepId, sweepState);

    try {
    while (queue.length > 0) {
      if (options.signal?.aborted) break;
      const item = queue.shift()!;
      sweepState.currentTile = item;
      const visitKey = `${item.zoom}:${item.x}:${item.y}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      const existingState = this.tileRepo.getTileState(world, mapCfg.name, item.zoom, item.x, item.y);
      if (existingState && existingState.exists === 0 && !item.forceReprobe) {
        continue;
      }

      const due = this.isProbeDue(world, mapCfg.name, item, existingState, sweepState.filter);

      let tileExists = existingState ? existingState.exists === 1 : false;
      let parentChanged = false;

      if (due) {
        const outcome = await this.probeAndSyncTile(world, mapCfg, sourceExt, item, existingState, options);
        tileExists = outcome.exists;
        parentChanged = outcome.changed;

        stats.probed += 1;
        if (outcome.fetched) stats.fetched += 1;
        if (outcome.recordInserted) stats.recordsInserted += 1;
        if (!outcome.exists) {
          stats.missing += 1;
        } else if (!outcome.recordInserted && !outcome.error) {
          stats.unchanged += 1;
        }
        if (outcome.error) stats.errors += 1;
      }

      if (tileExists && item.zoom > 0) {
        for (const child of getChildTiles(item.zoom, item.x, item.y)) {
          const minZoom = this.getAllowedMinZoom(world, mapCfg.name, child.zoom, child.x, child.y);
          if (child.zoom >= minZoom) {
            queue.push({
              zoom: child.zoom,
              x: child.x,
              y: child.y,
              forceReprobe: parentChanged,
            });
          }
        }
      }
    }
    } finally {
      sweepState.currentTile = null;
      this.activeSweeps.delete(sweepId);
    }
  }

  private async probeAndSyncTile(
    world: string,
    mapCfg: DynmapMapConfig,
    sourceExt: string,
    item: ProbeQueueItem,
    existingState: TileStateRow | null,
    options: { signal?: AbortSignal; now: number; allowHashOnly: boolean }
  ): Promise<{
    exists: boolean;
    fetched: boolean;
    changed: boolean;
    recordInserted: boolean;
    error: boolean;
  }> {
    const latestRecord = this.tileRepo.getLatestRecord(
      world,
      mapCfg.name,
      item.zoom,
      item.x,
      item.y
    );

    if (options.allowHashOnly) {
      return this.fetchAndRecordTile(world, mapCfg, sourceExt, item, latestRecord !== null, options);
    }

    if (latestRecord === null) {
      return this.fetchAndRecordTile(
        world,
        mapCfg,
        sourceExt,
        item,
        false,
        options,
        existingState?.etag,
        existingState?.last_modified
      );
    }

    try {
      const headRes = await this.dynmap.headTile(
        {
          world,
          prefix: mapCfg.prefix,
          zoom: item.zoom,
          x: item.x,
          y: item.y,
          ext: sourceExt,
          etag: existingState?.etag,
          lastModified: existingState?.last_modified,
        },
        options.signal
      );

      if (headRes.status === 'unchanged' && latestRecord !== null) {
        this.tileRepo.upsertTileState({
          world,
          map: mapCfg.name,
          zoom: item.zoom,
          x: item.x,
          y: item.y,
          etag: headRes.etag ?? existingState?.etag ?? null,
          lastModified: headRes.lastModified ?? existingState?.last_modified ?? null,
          lastChecked: options.now,
          lastStatus: headRes.httpStatus,
          exists: true,
        });
        return { exists: true, fetched: false, changed: false, recordInserted: false, error: false };
      }

      const headersMatch =
        existingState?.exists === 1 &&
        latestRecord !== null &&
        ((headRes.etag !== null && headRes.etag === existingState.etag) ||
          (headRes.lastModified !== null && headRes.lastModified === existingState.last_modified));

      if (headersMatch && !item.forceReprobe) {
        this.tileRepo.upsertTileState({
          world,
          map: mapCfg.name,
          zoom: item.zoom,
          x: item.x,
          y: item.y,
          etag: headRes.etag ?? existingState?.etag ?? null,
          lastModified: headRes.lastModified ?? existingState?.last_modified ?? null,
          lastChecked: options.now,
          lastStatus: headRes.httpStatus,
          exists: true,
        });
        return { exists: true, fetched: false, changed: false, recordInserted: false, error: false };
      }

      return await this.fetchAndRecordTile(
        world,
        mapCfg,
        sourceExt,
        item,
        latestRecord !== null,
        options,
        headRes.etag ?? existingState?.etag,
        headRes.lastModified ?? existingState?.last_modified
      );
    } catch (err) {
      if (err instanceof HttpRequestError && err.httpStatus === 404) {
        this.tileRepo.upsertTileState({
          world,
          map: mapCfg.name,
          zoom: item.zoom,
          x: item.x,
          y: item.y,
          etag: null,
          lastModified: null,
          lastChecked: options.now,
          lastStatus: 404,
          exists: false,
        });
        return { exists: false, fetched: false, changed: false, recordInserted: false, error: false };
      }
      this.logger?.warn({ world, map: mapCfg.name, ...item, err }, 'Tile HEAD probe failed');
      return {
        exists: existingState ? existingState.exists === 1 : false,
        fetched: false,
        changed: false,
        recordInserted: false,
        error: true,
      };
    }
  }

  private async fetchAndRecordTile(
    world: string,
    mapCfg: DynmapMapConfig,
    sourceExt: string,
    item: ProbeQueueItem,
    hadPriorRecord: boolean,
    options: { signal?: AbortSignal; now: number },
    fallbackEtag?: string | null,
    fallbackLastModified?: string | null
  ): Promise<{
    exists: boolean;
    fetched: boolean;
    changed: boolean;
    recordInserted: boolean;
    error: boolean;
  }> {
    try {
      const getRes = await this.dynmap.getTile(
        {
          world,
          prefix: mapCfg.prefix,
          zoom: item.zoom,
          x: item.x,
          y: item.y,
          ext: sourceExt,
        },
        options.signal
      );

      const etag = getRes.etag ?? fallbackEtag ?? null;
      const lastModified = getRes.lastModified ?? fallbackLastModified ?? null;
      const changedAt = resolveChangedAt(options.now, item.eventTs, lastModified);

      const written = await this.tileWriter.writeTile({
        world,
        map: mapCfg.name,
        zoom: item.zoom,
        x: item.x,
        y: item.y,
        sourceExt,
        originalBytes: getRes.body,
        changedAt,
        observedAt: options.now,
      });

      this.tileRepo.upsertTileState({
        world,
        map: mapCfg.name,
        zoom: item.zoom,
        x: item.x,
        y: item.y,
        etag,
        lastModified,
        lastChecked: options.now,
        lastStatus: getRes.httpStatus,
        exists: true,
      });

      return {
        exists: true,
        fetched: true,
        changed: written.inserted || !hadPriorRecord,
        recordInserted: written.inserted,
        error: false,
      };
    } catch (err) {
      if (err instanceof HttpRequestError && err.httpStatus === 404) {
        this.tileRepo.upsertTileState({
          world,
          map: mapCfg.name,
          zoom: item.zoom,
          x: item.x,
          y: item.y,
          etag: null,
          lastModified: null,
          lastChecked: options.now,
          lastStatus: 404,
          exists: false,
        });
        return { exists: false, fetched: false, changed: false, recordInserted: false, error: false };
      }
      this.logger?.warn({ world, map: mapCfg.name, ...item, err }, 'Tile GET fetch failed');
      return {
        exists: false,
        fetched: false,
        changed: false,
        recordInserted: false,
        error: true,
      };
    }
  }
}
