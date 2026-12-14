import { isWorldEnabled, type SkyeyeConfig } from '../config/schema';
import type { ControlRepository } from '../db/repositories/control';
import type { WorldStateRepository } from '../db/repositories/worldState';
import type { DynmapApiClient } from '../dynmap/client';
import type { DynmapConfiguration, DynmapWorldUpdate } from '../dynmap/schemas';
import type { AppLogger } from '../logger';

export interface WorldPollEventHandlers {
  onConfigChanged?: (newConfig: DynmapConfiguration) => Promise<void> | void;
  onMarkerComponentEvent?: (world: string, eventTimestamp: number) => Promise<void> | void;
  onTileEvent?: (world: string, tilePath: string, eventTimestamp: number) => Promise<void> | void;
  onCursorGap?: (world: string, gapMs: number) => Promise<void> | void;
  onWorldUpdate?: (world: string, update: DynmapWorldUpdate) => Promise<void> | void;
}

export class WorldPoller {
  private readonly config: SkyeyeConfig;
  private readonly dynmap: DynmapApiClient;
  private readonly controlRepo: ControlRepository;
  private readonly worldStateRepo: WorldStateRepository;
  private readonly logger?: AppLogger;
  private readonly handlers: WorldPollEventHandlers;

  private currentConfigHash: number | null = null;
  private readonly cursors = new Map<string, number>();
  private readonly lastWorldStateAt = new Map<string, number>();
  private readonly worldStateCadenceMs: number;
  private readonly lastPollSuccessAt = new Map<string, number>();

  constructor(deps: {
    config: SkyeyeConfig;
    dynmap: DynmapApiClient;
    controlRepo: ControlRepository;
    worldStateRepo: WorldStateRepository;
    worldStateCadenceMs: number;
    initialConfigHash?: number | null;
    logger?: AppLogger;
    handlers?: WorldPollEventHandlers;
  }) {
    this.config = deps.config;
    this.dynmap = deps.dynmap;
    this.controlRepo = deps.controlRepo;
    this.worldStateRepo = deps.worldStateRepo;
    this.worldStateCadenceMs = deps.worldStateCadenceMs;
    this.currentConfigHash = deps.initialConfigHash ?? null;
    this.logger = deps.logger;
    this.handlers = deps.handlers ?? {};
  }

  getCursor(world: string): number {
    const mem = this.cursors.get(world);
    if (mem !== undefined) return mem;
    const dbCursor = this.controlRepo.getCursor(world);
    if (dbCursor !== null) {
      this.cursors.set(world, dbCursor);
      return dbCursor;
    }
    return 0;
  }

  getAllCursors(): Record<string, number> {
    return Object.fromEntries(this.cursors.entries());
  }

  getCurrentConfigHash(): number | null {
    return this.currentConfigHash;
  }

  setCurrentConfigHash(hash: number): void {
    this.currentConfigHash = hash;
  }

  restoreCursors(): Record<string, number> {
    const rows = this.controlRepo.listAllCursors();
    for (const row of rows) {
      this.cursors.set(row.world, row.cursor_ms);
    }
    return this.getAllCursors();
  }

  async pollOnce(world: string, signal?: AbortSignal): Promise<{
    update: DynmapWorldUpdate;
    worldStateWritten: boolean;
    configReloaded: boolean;
    markerEvents: number;
  }> {
    const cursor = this.getCursor(world);
    const update = await this.dynmap.getWorldUpdate(world, cursor, signal);
    return this.processUpdate(world, update, signal);
  }

  async processUpdate(
    world: string,
    update: DynmapWorldUpdate,
    signal?: AbortSignal
  ): Promise<{
    update: DynmapWorldUpdate;
    worldStateWritten: boolean;
    configReloaded: boolean;
    markerEvents: number;
  }> {
    const prevCursor = this.getCursor(world);
    if (prevCursor > 0 && update.timestamp > prevCursor) {
      await this.handlers.onCursorGap?.(world, update.timestamp - prevCursor);
    }

    this.cursors.set(world, update.timestamp);
    this.controlRepo.upsertCursor(world, update.timestamp, Date.now());
    this.lastPollSuccessAt.set(world, update.timestamp);

    let configReloaded = false;
    if (this.currentConfigHash !== null && update.confighash !== this.currentConfigHash) {
      this.logger?.info(
        { prevHash: this.currentConfigHash, nextHash: update.confighash, world },
        'Server confighash changed; refreshing /up/configuration'
      );
      const nextCfg = await this.dynmap.getConfiguration(signal);
      this.currentConfigHash = nextCfg.confighash;
      this.controlRepo.saveConfigSnapshotIfAbsent(nextCfg.confighash, Date.now(), nextCfg);
      configReloaded = true;
      await this.handlers.onConfigChanged?.(nextCfg);
    } else if (this.currentConfigHash === null) {
      this.currentConfigHash = update.confighash;
    }

    const lastStateTs = this.lastWorldStateAt.get(world) ?? -Infinity;
    let worldStateWritten = false;
    if (update.timestamp - lastStateTs >= this.worldStateCadenceMs) {
      const permittedPlayers = update.players.filter((p) => isWorldEnabled(this.config, p.world));
      this.worldStateRepo.insert({
        world,
        ts: update.timestamp,
        serverTime: update.servertime,
        hasStorm: update.hasStorm,
        isThundering: update.isThundering,
        playerCount: update.currentcount ?? permittedPlayers.length,
        confighash: update.confighash,
      });
      this.lastWorldStateAt.set(world, update.timestamp);
      worldStateWritten = true;
    }

    let markerEvents = 0;
    for (const ev of update.updates) {
      if (ev.type === 'component') {
        markerEvents += 1;
      } else if (ev.type === 'tile' && 'name' in ev && typeof ev.name === 'string') {
        await this.handlers.onTileEvent?.(world, ev.name, ev.timestamp);
      }
    }
    if (markerEvents > 0) {
      await this.handlers.onMarkerComponentEvent?.(world, update.timestamp);
    }

    await this.handlers.onWorldUpdate?.(world, update);

    return {
      update,
      worldStateWritten,
      configReloaded,
      markerEvents,
    };
  }
}
