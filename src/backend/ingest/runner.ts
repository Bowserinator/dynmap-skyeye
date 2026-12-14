import type { FastifyInstance } from 'fastify';
import { startApiServer } from '../api/server';
import { isMapEnabled, isWorldEnabled, type SkyeyeConfig } from '../config/schema';
import { DbConnection } from '../db/connection';
import { runMigrations } from '../db/migrations';
import { createRepositories, type Repositories } from '../db/repositories';
import { DynmapApiClient } from '../dynmap/client';
import type { DynmapConfiguration, DynmapWorldConfig } from '../dynmap/schemas';
import { RateLimitedHttpClient, type BackoffState, type FetchLike } from '../http/client';
import { ClaimSpatialIndex } from '../index/claimIndex';
import { createLogger, ShutdownManager, type AppLogger } from '../logger';
import {
  getDbDiskUsage,
  getDirectoryDiskUsage,
  MaintenanceManager,
  type DbDiskUsageStats,
  type DiskUsageStats,
} from '../ops/maintenance';
import { recoverRuntimeState, type StartupRecoveryReport } from '../ops/recovery';
import { ImageStore } from '../store/imageStore';
import { TileWriter } from '../store/tileWriter';
import { HeatmapAggregator } from './heatmapJob';
import { MarkerIngestor } from './markerIngestor';
import { PlayerIngestor, PlayerReadService } from './playerIngestor';
import { IngestScheduler, resolveEffectiveCadenceMs } from './scheduler';
import { TileIngestor } from './tileIngestor';
import { WorldPoller } from './worldPoller';

/**
 * Runtime orchestrator wiring ingestion loops, spatial indexing, heatmap aggregation, maintenance, and the read API.
 */

export interface ActiveWorldPlan {
  world: DynmapWorldConfig;
  enabledMaps: string[];
}

export function resolveActiveWorlds(
  config: SkyeyeConfig,
  dynmapConfig: DynmapConfiguration
): ActiveWorldPlan[] {
  const active: ActiveWorldPlan[] = [];
  for (const world of dynmapConfig.worlds) {
    if (!isWorldEnabled(config, world.name)) continue;
    const enabledMaps = world.maps
      .filter((m) => isMapEnabled(config, world.name, m.name))
      .map((m) => m.name);
    active.push({ world, enabledMaps });
  }
  return active;
}

export class SkyeyeRuntime {
  readonly config: SkyeyeConfig;
  readonly logger: AppLogger;
  readonly shutdownManager: ShutdownManager;
  readonly dbConn: DbConnection;
  readonly repos: Repositories;
  readonly http: RateLimitedHttpClient;
  readonly dynmap: DynmapApiClient;
  readonly imageStore: ImageStore;
  readonly tileWriter: TileWriter;
  readonly claimIndex: ClaimSpatialIndex;
  readonly scheduler: IngestScheduler;
  readonly markerIngestor: MarkerIngestor;
  readonly playerIngestor: PlayerIngestor;
  readonly playerRead: PlayerReadService;
  readonly tileIngestor: TileIngestor;
  readonly heatmapAggregator: HeatmapAggregator;
  readonly maintenance: MaintenanceManager;
  readonly worldPoller: WorldPoller;

  private activeWorlds: ActiveWorldPlan[] = [];
  private serverUpdateRateMs = 2000;
  private started = false;
  private startedAt: number | null = null;
  private lastRecovery: StartupRecoveryReport | null = null;
  private apiServer: FastifyInstance | null = null;
  private readonly staticDir?: string | null;

  constructor(
    config: SkyeyeConfig,
    deps?: {
      dbPathOverride?: string;
      fetchImpl?: FetchLike;
      logger?: AppLogger;
      staticDir?: string | null;
    }
  ) {
    this.config = config;
    this.logger = deps?.logger ?? createLogger();
    this.staticDir = deps?.staticDir;
    this.shutdownManager = new ShutdownManager(this.logger);

    this.dbConn = new DbConnection({ dbPath: deps?.dbPathOverride ?? config.db.db_path });
    runMigrations(this.dbConn.db);
    this.repos = createRepositories(this.dbConn);

    this.http = new RateLimitedHttpClient(
      {
        userAgent: config.server.user_agent,
        maxConcurrentRequests: config.server.max_concurrent_requests,
        minRequestIntervalMs: config.server.min_request_interval,
        timeoutMs: config.server.timeout,
        backoff: config.server.backoff,
      },
      {
        sink: (entry) => {
          this.repos.control.insertSampleLog(entry);
        },
        fetchImpl: deps?.fetchImpl,
      }
    );

    this.dynmap = new DynmapApiClient(config.server.url, this.http);
    this.imageStore = new ImageStore(config.db.image_path, this.repos.images);
    this.tileWriter = new TileWriter(config.db.image_path, this.repos.tiles, config.tiles.storage);
    this.claimIndex = new ClaimSpatialIndex(config.tiles.claim_sets);
    this.scheduler = new IngestScheduler(this.logger);

    this.markerIngestor = new MarkerIngestor({
      config: this.config,
      dynmap: this.dynmap,
      entityRepo: this.repos.entities,
      imageRepo: this.repos.images,
      imageStore: this.imageStore,
      claimIndex: this.claimIndex,
      logger: this.logger,
    });

    this.playerIngestor = new PlayerIngestor({
      config: this.config,
      dynmap: this.dynmap,
      playerRepo: this.repos.players,
      imageStore: this.imageStore,
      sampleCadenceMs: this.config.sample_rate.player_metadata,
      logger: this.logger,
    });
    this.playerRead = new PlayerReadService(this.repos.players, () => this.playerIngestor.getActiveSamplesSnapshot());

    this.tileIngestor = new TileIngestor({
      config: this.config,
      dynmap: this.dynmap,
      tileRepo: this.repos.tiles,
      entityRepo: this.repos.entities,
      tileWriter: this.tileWriter,
      claimIndex: this.claimIndex,
      logger: this.logger,
    });

    this.heatmapAggregator = new HeatmapAggregator({
      conn: this.dbConn,
      playerRepo: this.repos.players,
      heatmapRepo: this.repos.heatmap,
      logger: this.logger,
    });

    this.maintenance = new MaintenanceManager({
      conn: this.dbConn,
      tileRepo: this.repos.tiles,
      imageBasePath: config.db.image_path,
      storageExtHint: config.tiles.storage.mode === 'original' ? undefined : config.tiles.storage.mode,
      logger: this.logger,
    });

    this.worldPoller = new WorldPoller({
      config: this.config,
      dynmap: this.dynmap,
      controlRepo: this.repos.control,
      worldStateRepo: this.repos.worldState,
      worldStateCadenceMs: config.sample_rate.world_metadata,
      logger: this.logger,
      handlers: {
        onConfigChanged: async (nextCfg) => {
          this.applyDynmapConfiguration(nextCfg);
        },
        onMarkerComponentEvent: async (world, ts) => {
          const outcome = await this.markerIngestor.ingestWorld(world, {
            signal: this.scheduler.getSignal(),
            now: ts,
          });
          if (outcome.claimIndexRebuilt) {
            this.tileIngestor.onClaimsChanged(world);
          }
        },
        onTileEvent: (world, tilePath, eventTs) => {
          this.tileIngestor.enqueueTileEvent(world, tilePath, eventTs);
        },
        onCursorGap: (world, gapMs) => {
          this.tileIngestor.notifyCursorGap(world, gapMs);
        },
        onWorldUpdate: async (_world, update) => {
          await this.playerIngestor.ingestPlayers(
            update.players,
            update.timestamp,
            this.scheduler.getSignal()
          );
        },
      },
    });

    this.shutdownManager.register('sqlite', () => this.dbConn.close());
    this.shutdownManager.register('heatmap-final', () => {
      this.heatmapAggregator.foldPendingChunks();
    });
    this.shutdownManager.register('player-flush', () => {
      this.playerIngestor.flushAll();
      this.repos.players.closeAllOpenSessions(Date.now());
    });
    this.shutdownManager.register('scheduler', () => this.scheduler.stop());
  }

  applyDynmapConfiguration(dynmapConfig: DynmapConfiguration): void {
    this.serverUpdateRateMs = dynmapConfig.updaterate;
    this.worldPoller.setCurrentConfigHash(dynmapConfig.confighash);
    this.repos.control.saveConfigSnapshotIfAbsent(dynmapConfig.confighash, Date.now(), dynmapConfig);

    const nextActive = resolveActiveWorlds(this.config, dynmapConfig);
    this.activeWorlds = nextActive;
    this.tileIngestor.setWorldPlans(nextActive);

    for (const plan of nextActive) {
      this.claimIndex.rebuildWorldFromDb(plan.world.name, this.repos.entities);
    }

    if (this.started) {
      this.scheduleActiveWorldTasks();
    }
  }


  getStatus(): {
    started: boolean;
    serverUpdateRateMs: number;
    configHash: number | null;
    activeWorlds: Array<{ name: string; maps: string[] }>;
    cursors: Record<string, number>;
    backoff: BackoffState;
    claims: Array<{ world: string; claimCount: number; rebuiltAt: number | null }>;
    dirtyTilesQueued: number;
    tasks: Array<{ name: string; kind: 'loop' | 'cron'; intervalMs?: number }>;
  } {
    return {
      started: this.started,
      serverUpdateRateMs: this.serverUpdateRateMs,
      configHash: this.worldPoller.getCurrentConfigHash(),
      activeWorlds: this.activeWorlds.map((w) => ({ name: w.world.name, maps: w.enabledMaps })),
      cursors: this.worldPoller.getAllCursors(),
      backoff: this.http.getBackoffState(),
      claims: this.claimIndex.getStats(),
      dirtyTilesQueued: this.tileIngestor.getDirtyQueueSize(),
      tasks: this.scheduler.listTasks(),
    };
  }

  getMetrics(): {
    started: boolean;
    uptimeMs: number;
    queueDepth: number;
    configHash: number | null;
    activeWorlds: Array<{ name: string; maps: string[] }>;
    cursors: Record<string, number>;
    backoff: BackoffState;
    claims: Array<{ world: string; claimCount: number; rebuiltAt: number | null }>;
    sampleStats15m: {
      total: number;
      ok: number;
      unchanged: number;
      failed: number;
      failureRate: number;
    };
    sampleStatsAll: {
      total: number;
      ok: number;
      unchanged: number;
      failed: number;
      failureRate: number;
    };
    storage: {
      db: DbDiskUsageStats;
      images: DiskUsageStats;
    };
    recovery: StartupRecoveryReport | null;
    tasks: Array<{ name: string; kind: 'loop' | 'cron'; intervalMs?: number }>;
  } {
    const status = this.getStatus();
    const now = Date.now();
    return {
      started: status.started,
      uptimeMs: this.startedAt !== null ? Math.max(0, now - this.startedAt) : 0,
      queueDepth: status.dirtyTilesQueued,
      configHash: status.configHash,
      activeWorlds: status.activeWorlds,
      cursors: status.cursors,
      backoff: status.backoff,
      claims: status.claims,
      sampleStats15m: this.repos.control.getSampleStats(now - 15 * 60_000),
      sampleStatsAll: this.repos.control.getSampleStats(),
      storage: {
        db: getDbDiskUsage(this.dbConn.filePath),
        images: getDirectoryDiskUsage(this.imageStore.getBasePath()),
      },
      recovery: this.lastRecovery,
      tasks: status.tasks,
    };
  }

  async start(options?: { withApiServer?: boolean }): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();

    this.lastRecovery = recoverRuntimeState({
      controlRepo: this.repos.control,
      playerRepo: this.repos.players,
      worldStateRepo: this.repos.worldState,
      imageBasePath: this.config.db.image_path,
      logger: this.logger,
    });
    this.worldPoller.restoreCursors();

    this.heatmapAggregator.runBackfill();

    if (options?.withApiServer && !this.apiServer) {
      const startedApi = await startApiServer({
        config: this.config,
        repos: this.repos,
        imageStore: this.imageStore,
        tileWriter: this.tileWriter,
        playerRead: this.playerRead,
        heatmap: this.heatmapAggregator,
        metricsProvider: () => this.getMetrics(),
        queueProvider: (limit?: number) => this.tileIngestor.getQueueSnapshot(limit),
        queuedTilesProvider: (world: string, map: string) =>
          this.tileIngestor.getQueuedTileCoords(world, map),
        logger: this.logger,
        staticDir: this.staticDir,
      });
      this.apiServer = startedApi.app;
      this.shutdownManager.register('api-server', async () => {
        if (this.apiServer) {
          await this.apiServer.close();
          this.apiServer = null;
        }
      });
    }

    const dynmapConfig = await this.dynmap.getConfiguration(this.scheduler.getSignal());
    this.applyDynmapConfiguration(dynmapConfig);

    for (const plan of this.activeWorlds) {
      const outcome = await this.markerIngestor.ingestWorld(plan.world.name, {
        signal: this.scheduler.getSignal(),
      });
      if (outcome.claimIndexRebuilt) {
        this.tileIngestor.onClaimsChanged(plan.world.name);
      }
    }

    this.scheduleActiveWorldTasks();
    this.scheduler.start();
  }

  async stop(): Promise<void> {
    this.started = false;
    await this.shutdownManager.shutdown('stop');
  }

  private scheduleActiveWorldTasks(): void {
    for (const task of this.scheduler.listTasks()) {
      if (
        task.name.startsWith('poll:') ||
        task.name.startsWith('markers:') ||
        task.name.startsWith('tiles-') ||
        task.name.startsWith('maintenance:') ||
        task.name === 'heatmap:fold'
      ) {
        this.scheduler.cancelTask(task.name);
      }
    }

    const pollCadence = resolveEffectiveCadenceMs(
      this.config.sample_rate.player_metadata,
      this.serverUpdateRateMs
    );
    const markerCadence = resolveEffectiveCadenceMs(
      this.config.sample_rate.marker_metadata,
      this.serverUpdateRateMs
    );
    const wildernessTileCadence = resolveEffectiveCadenceMs(
      this.config.sample_rate.wilderness_world_tiles,
      this.serverUpdateRateMs
    );
    const claimedTileCadence = resolveEffectiveCadenceMs(
      this.config.sample_rate.claimed_world_tiles,
      this.serverUpdateRateMs
    );
    const dirtyTileCadence = Math.max(2_000, pollCadence);

    for (const plan of this.activeWorlds) {
      const worldName = plan.world.name;
      this.scheduler.scheduleIntervalLoop(
        `poll:${worldName}`,
        pollCadence,
        async (signal) => {
          await this.worldPoller.pollOnce(worldName, signal);
        },
        { runImmediately: true }
      );

      this.scheduler.scheduleIntervalLoop(
        `markers:${worldName}`,
        markerCadence,
        async (signal) => {
          const outcome = await this.markerIngestor.ingestWorld(worldName, { signal });
          if (outcome.claimIndexRebuilt) {
            this.tileIngestor.onClaimsChanged(worldName);
          }
        },
        { runImmediately: false }
      );

      this.scheduler.scheduleIntervalLoop(
        `tiles-dirty:${worldName}`,
        dirtyTileCadence,
        async (signal) => {
          if (this.tileIngestor.hasPendingClaimReeval(worldName)) {
            await this.tileIngestor.reevaluateClaimTiles(worldName, { signal });
          }
          await this.tileIngestor.processDirtyQueue({ world: worldName, signal });
        },
        { runImmediately: false }
      );

      this.scheduler.scheduleIntervalLoop(
        `tiles-wilderness:${worldName}`,
        wildernessTileCadence,
        async (signal) => {
          await this.tileIngestor.sweepWorld(worldName, { tier: 'wilderness', signal });
        },
        { runImmediately: true }
      );

      this.scheduler.scheduleIntervalLoop(
        `tiles-claimed:${worldName}`,
        claimedTileCadence,
        async (signal) => {
          await this.tileIngestor.sweepWorld(worldName, { tier: 'claimed', signal });
        },
        { runImmediately: true }
      );
    }

    this.scheduler.scheduleIntervalLoop(
      'heatmap:fold',
      60_000,
      async () => {
        this.heatmapAggregator.foldPendingChunks();
        this.heatmapAggregator.rollupCheckpoints();
      },
      { runImmediately: false }
    );

    this.scheduler.scheduleIntervalLoop(
      'maintenance:wal',
      this.config.maintenance.wal_checkpoint_interval,
      async () => {
        this.maintenance.checkpointWal('TRUNCATE');
      },
      { runImmediately: false }
    );

    if (
      this.config.maintenance.tile_retention_versions !== undefined ||
      this.config.maintenance.tile_retention_max_age !== undefined
    ) {
      this.scheduler.scheduleIntervalLoop(
        'maintenance:prune',
        this.config.maintenance.prune_interval,
        async () => {
          this.maintenance.pruneTileRecords({
            keepLatestVersions: this.config.maintenance.tile_retention_versions,
            maxAgeMs: this.config.maintenance.tile_retention_max_age,
          });
        },
        { runImmediately: false }
      );
    }

    if (this.config.maintenance.vacuum_cron) {
      this.scheduler.scheduleCron(
        'maintenance:vacuum',
        this.config.maintenance.vacuum_cron,
        async () => {
          this.maintenance.vacuumDatabase();
        }
      );
    }
  }
}
