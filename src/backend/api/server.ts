import fs from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { clamp } from '../../utils/math';
import { DEFAULT_SEALEVEL, DynmapProjection, type WorldBoundingBox } from '../../utils/projection';
import { getChildTiles } from '../../utils/tiles';
import { DAY_MS, formatServerTime, HOUR_MS, MINUTE_MS } from '../../utils/time';
import { isMapEnabled, isWorldEnabled, type SkyeyeConfig } from '../config/schema';
import { isMap3d, resolveMinZ } from '../config/tileZoom';
import type { Repositories } from '../db/repositories';
import type { DynmapConfiguration } from '../dynmap/schemas';
import type { SampleKind } from '../http/client';
import type { HeatmapAggregator } from '../ingest/heatmapJob';
import { ClaimSpatialIndex } from '../index/claimIndex';
import type { PlayerReadService } from '../ingest/playerIngestor';
import type { QueuedTileCoords, QueuedTileItem, TileQueueSnapshot } from '../ingest/tileIngestor';
import type { AppLogger } from '../logger';
import { getDbDiskUsage, getDirectoryDiskUsage } from '../ops/maintenance';
import type { ImageStore } from '../store/imageStore';
import { resolveImageFilePath, type ImageKind } from '../store/paths';
import type { TileWriter } from '../store/tileWriter';

/**
 * Fastify HTTP read API serving archived map metadata, tiles, markers, players, timeline buckets, heatmaps, and operational metrics.
 */

export interface ApiServerDeps {
  config: SkyeyeConfig;
  repos: Repositories;
  imageStore: ImageStore;
  tileWriter: TileWriter;
  playerRead: PlayerReadService;
  heatmap: HeatmapAggregator;
  metricsProvider?: () => unknown;
  queueProvider?: (limit?: number) => TileQueueSnapshot;
  queuedTilesProvider?: (world: string, map: string) => QueuedTileCoords;
  logger?: AppLogger;
  staticDir?: string | null;
}

const MAX_TIMELINE_BUCKETS = 2_000;
const MAX_QUEUE_LIMIT = 2_000;
const DEFAULT_WORLD_HALF_EXTENT = 512;
const MAX_HEATMAP_FRAMES = 3_600;
const MAX_TRACE_FRAMES = 2_592_000;
const DEFAULT_HEATMAP_BASE_CELL = 4;

const VALID_KINDS: ReadonlySet<SampleKind> = new Set([
  'world',
  'markers',
  'players',
  'tile_head',
  'tile_get',
  'config',
  'face',
  'icon',
]);

function mimeForTileExtension(ext: string): string {
  const clean = ext.toLowerCase().replace(/^\./, '');
  if (clean === 'png') return 'image/png';
  if (clean === 'webp') return 'image/webp';
  if (clean === 'avif') return 'image/avif';
  if (clean === 'jpg' || clean === 'jpeg') return 'image/jpeg';
  return 'application/octet-stream';
}

function parseOptionalNumber(raw: unknown): number | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function resolveStaticRoot(explicit?: string | null): string | null {
  if (explicit === null) return null;
  const candidate = explicit ?? path.resolve(process.cwd(), 'dist');
  return fs.existsSync(path.join(candidate, 'index.html')) ? candidate : null;
}

export async function createApiServer(deps: ApiServerDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  app.get('/api/mode', async () => ({ mode: 'standalone' }));

  app.get('/api/worlds', async (_request, reply) => {
    const snap = deps.repos.control.getLatestConfigSnapshot();
    if (!snap) {
      return reply.send({
        updaterate: 2000,
        confighash: null,
        imageFormat: 'jpg',
        dataBounds: deps.repos.control.getDataTimeBounds(),
        worlds: [],
      });
    }

    const parsed = JSON.parse(snap.json) as DynmapConfiguration;
    return reply.send({
      updaterate: parsed.updaterate,
      confighash: parsed.confighash,
      defaultworld: parsed.defaultworld ?? null,
      defaultmap: parsed.defaultmap ?? null,
      defaultzoom: parsed.defaultzoom ?? null,
      storageMode: deps.config.tiles.storage.mode,
      sampleRates: {
        playerMetadataMs: deps.config.sample_rate.player_metadata,
        worldMetadataMs: deps.config.sample_rate.world_metadata,
        markerMetadataMs: deps.config.sample_rate.marker_metadata,
      },
      tileRefreshIntervalMs: deps.config.frontend.tile_refresh_interval,
      playerTrailWindowMs: deps.config.frontend.player_trail_window,
      dataBounds: deps.repos.control.getDataTimeBounds(),
      tilesConfig: {
        wildernessMinZ: deps.config.tiles.wilderness_min_z,
        claimedMinZ: deps.config.tiles.claimed_min_z,
        wildernessMinZ3d: resolveMinZ(deps.config.tiles, undefined, 'wilderness', true),
        claimedMinZ3d: resolveMinZ(deps.config.tiles, undefined, 'claimed', true),
        perMap: deps.config.tiles.per_map,
      },
      worlds: parsed.worlds
        .filter((w) => isWorldEnabled(deps.config, w.name))
        .map((w) => ({
          name: w.name,
          title: w.title ?? w.name,
          center: w.center ?? { x: 0, y: DEFAULT_SEALEVEL, z: 0 },
          extrazoomout: w.extrazoomout ?? 0,
          sealevel: w.sealevel ?? DEFAULT_SEALEVEL,
          maps: w.maps
            .filter((m) => isMapEnabled(deps.config, w.name, m.name))
            .map((m) => ({
              name: m.name,
              title: m.title ?? m.name,
              prefix: m.prefix,
              type: m.type ?? null,
              scale: m.scale ?? null,
              imageFormat: m['image-format'] ?? 'jpg',
              mapzoomout: m.mapzoomout,
              mapzoomin: m.mapzoomin ?? 0,
              worldtomap: m.worldtomap,
              maptoworld: m.maptoworld,
              compassview: m.compassview ?? 'S',
              azimuth: m.azimuth ?? null,
              inclination: m.inclination ?? null,
            })),
        })),
    });
  });

  app.get<{ Querystring: { world?: string; t?: string } }>(
    '/api/world-state',
    async (request, reply) => {
      const world = request.query.world;
      const t = parseOptionalNumber(request.query.t) ?? Date.now();
      const state = deps.repos.worldState.getAtOrBefore(t, world);
      const latest = deps.repos.worldState.getLatest(world);
      const validityWindowMs = deps.config.sample_rate.world_metadata * 2;
      const ageMs = state ? Math.abs(t - state.ts) : null;
      return reply.send({
        world: world ?? null,
        t,
        latestTs: latest?.ts ?? null,
        validityWindowMs,
        ageMs,
        isStale: state === null || (ageMs !== null && ageMs > validityWindowMs),
        state,
        serverTimeInfo: state ? formatServerTime(state.server_time) : null,
      });
    }
  );

  app.get<{
    Params: { world: string; map: string; z: string; x: string; y: string };
    Querystring: { t?: string };
  }>('/api/tiles/:world/:map/:z/:x/:y', async (request, reply) => {
    const { world, map, z: zRaw, x: xRaw, y: yRaw } = request.params;
    const zoom = Number.parseInt(zRaw, 10);
    const x = Number.parseInt(xRaw, 10);
    const y = Number.parseInt(yRaw.replace(/\.[a-zA-Z0-9]+$/, ''), 10);
    if (!Number.isInteger(zoom) || zoom < 0 || !Number.isInteger(x) || !Number.isInteger(y)) {
      return reply.code(400).send({ error: 'Invalid tile coordinates' });
    }

    const t = parseOptionalNumber(request.query.t) ?? Date.now();
    let sourceExt = 'jpg';
    const snap = deps.repos.control.getLatestConfigSnapshot();
    if (snap) {
      const cfg = JSON.parse(snap.json) as DynmapConfiguration;
      const worldCfg = cfg.worlds.find((w) => w.name === world);
      const mapCfg = worldCfg?.maps.find((m) => m.name === map);
      if (mapCfg?.['image-format']) {
        sourceExt = mapCfg['image-format'];
      }
    }

    const resolved = deps.tileWriter.resolveTilePathAtOrBefore({
      world,
      map,
      zoom,
      x,
      y,
      sourceExt,
      t,
    });
    if (!resolved) {
      return reply.code(404).send({ error: 'Tile not found' });
    }

    reply.header('Content-Type', mimeForTileExtension(resolved.ext));
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    reply.header('X-Skyeye-Changed-At', String(resolved.changedAt));
    return reply.send(fs.createReadStream(resolved.filePath));
  });

  app.get<{
    Querystring: {
      world?: string;
      t?: string;
      sets?: string;
      minX?: string;
      maxX?: string;
      minZ?: string;
      maxZ?: string;
    };
  }>('/api/markers', async (request, reply) => {
    const world = request.query.world;
    if (!world) {
      return reply.code(400).send({ error: 'Missing required query parameter: world' });
    }

    const t = parseOptionalNumber(request.query.t) ?? Date.now();
    const setIds = request.query.sets
      ? request.query.sets
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const minX = parseOptionalNumber(request.query.minX);
    const maxX = parseOptionalNumber(request.query.maxX);
    const minZ = parseOptionalNumber(request.query.minZ);
    const maxZ = parseOptionalNumber(request.query.maxZ);
    const bbox =
      minX !== null && maxX !== null && minZ !== null && maxZ !== null
        ? { minX, maxX, minZ, maxZ }
        : undefined;

    const rows = deps.repos.entities.queryAtTime(world, t, { setIds, bbox });
    const iconCache = new Map<string, string | null>();
    const resolveMarkerIconImage = (iconId: string | null): string | null => {
      if (!iconId) return null;
      if (iconCache.has(iconId)) return iconCache.get(iconId) ?? null;
      const found = deps.repos.images.findLatestBySubjectPrefix('marker', iconId)?.name ?? null;
      iconCache.set(iconId, found);
      return found;
    };

    return reply.send({
      world,
      t,
      entities: rows.map((row) => ({
        intervalId: row.interval_id,
        recordId: row.record_id,
        world: row.world,
        kind: row.kind,
        setId: row.set_id,
        entityKey: row.entity_key,
        minX: row.min_x,
        maxX: row.max_x,
        minZ: row.min_z,
        maxZ: row.max_z,
        icon: row.icon,
        iconImage: resolveMarkerIconImage(row.icon),
        validFrom: row.valid_from,
        lastConfirmed: row.last_confirmed,
        validTo: row.valid_to,
        data: JSON.parse(row.data_json) as unknown,
      })),
    });
  });

  app.get<{ Querystring: { t?: string } }>('/api/players', async (request, reply) => {
    const t = parseOptionalNumber(request.query.t) ?? Date.now();
    const players = deps.playerRead.getPositionsAt(t);
    return reply.send({
      t,
      validityWindowMs: deps.config.sample_rate.player_metadata * 2,
      players,
    });
  });

  app.get('/api/players/directory', async (_request, reply) => {
    return reply.send({
      players: deps.playerRead.listPlayerDirectory(),
    });
  });

  app.get<{
    Params: { playerId: string };
    Querystring: { from?: string; to?: string; frames?: string };
  }>('/api/players/:playerId/trace', async (request, reply) => {
    const playerId = Number.parseInt(request.params.playerId, 10);
    if (!Number.isInteger(playerId) || playerId < 0) {
      return reply.code(400).send({ error: 'Invalid playerId' });
    }
    const to = parseOptionalNumber(request.query.to) ?? Date.now();
    const from = parseOptionalNumber(request.query.from) ?? to - HOUR_MS;
    const minTs = Math.min(from, to);
    const maxTs = Math.max(from, to);
    const requestedFrames = parseOptionalNumber(request.query.frames);
    const frames =
      requestedFrames === null
        ? undefined
        : clamp(Math.floor(requestedFrames), 1, MAX_TRACE_FRAMES);
    const trace = deps.playerRead.getPlayerTrace(playerId, minTs, maxTs, frames);
    if (!trace) {
      return reply.code(404).send({ error: 'Player not found' });
    }
    return reply.send({
      player: trace.player,
      from: minTs,
      to: maxTs,
      points: trace.points,
    });
  });

  app.get<{
    Querystring: { world?: string; from?: string; to?: string; playerId?: string };
  }>('/api/players/tracks', async (request, reply) => {
    const world = request.query.world;
    if (!world) {
      return reply.code(400).send({ error: 'Missing required query parameter: world' });
    }
    const to = parseOptionalNumber(request.query.to) ?? Date.now();
    const from = parseOptionalNumber(request.query.from) ?? to - HOUR_MS;
    const playerIdNum = parseOptionalNumber(request.query.playerId);
    const tracks = deps.playerRead.getWorldTracksRange(
      world,
      Math.min(from, to),
      Math.max(from, to),
      playerIdNum !== null ? Math.floor(playerIdNum) : undefined
    );
    return reply.send({ world, from, to, tracks });
  });

  app.get<{ Params: { kind: string; name: string } }>(
    '/api/images/:kind/:name',
    async (request, reply) => {
      const { kind, name } = request.params;
      if (kind !== 'marker' && kind !== 'player') {
        return reply.code(400).send({ error: 'Invalid image kind' });
      }
      if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
        return reply.code(400).send({ error: 'Invalid image name' });
      }

      const imageKind: ImageKind = kind;
      let meta = deps.repos.images.getByName(name);
      if (!meta && imageKind === 'marker') {
        meta = deps.repos.images.findLatestBySubjectPrefix('marker', name.replace(/\.[a-zA-Z0-9]+$/, ''));
      }
      if (!meta || meta.kind !== imageKind || !deps.imageStore.existsOnDisk(imageKind, meta.name)) {
        return reply.code(404).send({ error: 'Image not found' });
      }

      const filePath = resolveImageFilePath(deps.imageStore.getBasePath(), imageKind, meta.name);
      reply.header('Content-Type', meta.mime);
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      return reply.send(fs.createReadStream(filePath));
    }
  );

  app.get<{
    Querystring: { from?: string; to?: string; buckets?: string; bucketMs?: string; kinds?: string };
  }>('/api/timeline', async (request, reply) => {
    const to = parseOptionalNumber(request.query.to) ?? Date.now();
    const from = parseOptionalNumber(request.query.from) ?? to - DAY_MS;
    const bucketMs = parseOptionalNumber(request.query.bucketMs);
    const buckets = Math.max(
      1,
      Math.min(MAX_TIMELINE_BUCKETS, Math.floor(parseOptionalNumber(request.query.buckets) ?? 120))
    );

    let kinds: SampleKind[] | undefined;
    if (request.query.kinds) {
      const parsed = request.query.kinds
        .split(',')
        .map((k) => k.trim())
        .filter((k): k is SampleKind => VALID_KINDS.has(k as SampleKind));
      if (parsed.length > 0) kinds = parsed;
    }

    if (bucketMs !== null && bucketMs >= 1) {
      const alignedFrom = Math.min(from, to);
      const alignedTo = Math.min(Math.max(from, to), alignedFrom + MAX_TIMELINE_BUCKETS * bucketMs);
      return reply.send({
        from: alignedFrom,
        to: alignedTo,
        bucketMs,
        dataBounds: deps.repos.control.getDataTimeBounds(),
        items: deps.repos.control.aggregateAlignedTimelineBuckets({
          from: alignedFrom,
          to: alignedTo,
          bucketMs,
          kinds,
        }),
      });
    }

    const items = deps.repos.control.aggregateTimelineBuckets({
      from: Math.min(from, to),
      to: Math.max(from, to),
      buckets,
      kinds,
    });

    return reply.send({
      from,
      to,
      buckets,
      dataBounds: deps.repos.control.getDataTimeBounds(),
      items,
    });
  });

  app.get<{
    Querystring: { world?: string; t?: string; cell?: string };
  }>('/api/heatmap', async (request, reply) => {
    const world = request.query.world;
    if (!world) {
      return reply.code(400).send({ error: 'Missing required query parameter: world' });
    }
    const t = parseOptionalNumber(request.query.t) ?? Date.now();
    const cell = parseOptionalNumber(request.query.cell) ?? undefined;
    const result = deps.heatmap.getHeatmap(world, t, cell);
    return reply.send(result);
  });

  app.get<{
    Querystring: { world?: string; from?: string; to?: string; frames?: string; cell?: string };
  }>('/api/heatmap/frames', async (request, reply) => {
    const world = request.query.world;
    if (!world) {
      return reply.code(400).send({ error: 'Missing required query parameter: world' });
    }
    const to = parseOptionalNumber(request.query.to) ?? Date.now();
    const from = parseOptionalNumber(request.query.from) ?? to - HOUR_MS;
    const minTs = Math.min(from, to);
    const maxTs = Math.max(from, to);
    const frameCount = clamp(
      Math.floor(parseOptionalNumber(request.query.frames) ?? 900),
      1,
      MAX_HEATMAP_FRAMES
    );
    const baseCellSize = clamp(
      Math.floor(parseOptionalNumber(request.query.cell) ?? DEFAULT_HEATMAP_BASE_CELL),
      1,
      256
    );
    const frames = deps.playerRead.getHeatmapFrames(world, minTs, maxTs, frameCount, baseCellSize);
    return reply.send({
      world,
      from: minTs,
      to: maxTs,
      frameCount,
      baseCellSize,
      frames,
    });
  });

  const buildStatusPayload = () => {
    if (deps.metricsProvider) {
      return deps.metricsProvider();
    }
    const imageDisk = getDirectoryDiskUsage(deps.imageStore.getBasePath());
    const dbFile = path.join(path.resolve(deps.config.db.db_path), 'skyeye.db');
    const dbDisk = getDbDiskUsage(dbFile);
    return {
      ok: true,
      sampleStatsAll: deps.repos.control.getSampleStats(),
      sampleStats15m: deps.repos.control.getSampleStats(Date.now() - 15 * MINUTE_MS),
      storage: {
        db: dbDisk,
        images: imageDisk,
      },
    };
  };

  app.get('/api/status', async (_request, reply) => {
    return reply.send(buildStatusPayload());
  });

  app.get('/api/metrics', async (_request, reply) => {
    return reply.send(buildStatusPayload());
  });

  app.get<{
    Querystring: { world?: string; map?: string };
  }>('/api/queue/tiles', async (request, reply) => {
    const world = request.query.world?.trim();
    const map = request.query.map?.trim();
    if (!world || !map) {
      return reply.code(400).send({ error: 'Missing required query parameters: world, map' });
    }

    const live = deps.queuedTilesProvider ? deps.queuedTilesProvider(world, map) : null;
    return reply.send({
      capturedAt: live?.capturedAt ?? Date.now(),
      mode: live ? 'live' : 'standalone',
      world,
      map,
      tiles: live?.tiles ?? [],
      total: live?.total ?? 0,
      truncated: live?.truncated ?? false,
    });
  });

  app.get<{
    Querystring: { world?: string; map?: string; reason?: string; limit?: string };
  }>('/api/queue', async (request, reply) => {
    const worldFilter = request.query.world?.trim() || undefined;
    const mapFilter = request.query.map?.trim() || undefined;
    const reasonFilter = request.query.reason?.trim() || undefined;
    const limit = Math.max(
      1,
      Math.min(MAX_QUEUE_LIMIT, Math.floor(parseOptionalNumber(request.query.limit) ?? 500))
    );

    const liveSnap = deps.queueProvider ? deps.queueProvider(MAX_QUEUE_LIMIT) : null;
    const queuedKeySet = new Set<string>();
    const queuedCountByMap = new Map<string, number>();
    const queuedItems: QueuedTileItem[] = [];
    let queuedMatchCount = 0;

    if (liveSnap) {
      for (const item of liveSnap.queuedTiles) {
        const key = `${item.world}\0${item.map}\0${item.zoom}\0${item.x}\0${item.y}`;
        queuedKeySet.add(key);
        const mk = `${item.world}/${item.map}`;
        queuedCountByMap.set(mk, (queuedCountByMap.get(mk) ?? 0) + 1);

        if (worldFilter && item.world !== worldFilter) continue;
        if (mapFilter && item.map !== mapFilter) continue;
        queuedMatchCount += 1;
        if (queuedItems.length < limit) {
          queuedItems.push(item);
        }
      }
    }

    const recordStatsMap = new Map<string, { downloadedCount: number; versionCount: number }>();
    for (const row of deps.repos.tiles.listMapRecordStats()) {
      recordStatsMap.set(`${row.world}/${row.map}`, {
        downloadedCount: row.downloadedCount,
        versionCount: row.versionCount,
      });
    }

    const maps: Array<{
      world: string;
      worldTitle: string;
      map: string;
      mapTitle: string;
      mapzoomout: number;
      expectedRootCount: number;
      downloadedCount: number;
      versionCount: number;
      queuedCount: number;
      unprobedCount: number;
      missingOrFailedCount: number;
      notDownloadedCount: number;
    }> = [];

    type NotDownloadedReason = 'unprobed_root' | 'unprobed_child' | 'missing_404' | 'checked_no_record';
    const allNotDownloaded: Array<{
      world: string;
      map: string;
      zoom: number;
      x: number;
      y: number;
      reason: NotDownloadedReason;
      lastChecked: number | null;
      lastStatus: number | null;
      inQueue: boolean;
    }> = [];

    const cfgSnap = deps.repos.control.getLatestConfigSnapshot();
    if (cfgSnap) {
      const parsed = JSON.parse(cfgSnap.json) as DynmapConfiguration;
      const claimIndex = new ClaimSpatialIndex(deps.config.tiles.claim_sets);

      for (const w of parsed.worlds) {
        if (!isWorldEnabled(deps.config, w.name)) continue;
        claimIndex.rebuildWorldFromDb(w.name, deps.repos.entities);

        const markers = deps.repos.entities.getCurrentlyOpen(w.name, ['markers']);
        const borderName = `_worldborder_${w.name}`;
        const border =
          markers.find((e) => e.kind === 'area' && e.entity_key === borderName) ??
          markers.find((e) => e.kind === 'area' && e.entity_key.startsWith('_worldborder_'));

        for (const m of w.maps) {
          if (!isMapEnabled(deps.config, w.name, m.name)) continue;

          const proj = new DynmapProjection({
            worldtomap: m.worldtomap,
            maptoworld: m.maptoworld,
          });
          const states = deps.repos.tiles.listTileStates(w.name, m.name);
          const recordCoords = deps.repos.tiles.listDownloadedTileCoords(w.name, m.name);

          let bounds: WorldBoundingBox;
          if (border) {
            bounds = {
              minX: Math.min(border.min_x, border.max_x),
              maxX: Math.max(border.min_x, border.max_x),
              minZ: Math.min(border.min_z, border.max_z),
              maxZ: Math.max(border.min_z, border.max_z),
            };
          } else if (recordCoords.length > 0) {
            let minX = Infinity;
            let maxX = -Infinity;
            let minZ = Infinity;
            let maxZ = -Infinity;
            for (const tile of recordCoords) {
              const box = proj.tileWorldBoundingBox(tile.x, tile.y, tile.zoom);
              if (box.minX < minX) minX = box.minX;
              if (box.maxX > maxX) maxX = box.maxX;
              if (box.minZ < minZ) minZ = box.minZ;
              if (box.maxZ > maxZ) maxZ = box.maxZ;
            }
            bounds = Number.isFinite(minX)
              ? { minX, maxX, minZ, maxZ }
              : {
                  minX: (w.center?.x ?? 0) - DEFAULT_WORLD_HALF_EXTENT,
                  maxX: (w.center?.x ?? 0) + DEFAULT_WORLD_HALF_EXTENT,
                  minZ: (w.center?.z ?? 0) - DEFAULT_WORLD_HALF_EXTENT,
                  maxZ: (w.center?.z ?? 0) + DEFAULT_WORLD_HALF_EXTENT,
                };
          } else {
            bounds = {
              minX: (w.center?.x ?? 0) - DEFAULT_WORLD_HALF_EXTENT,
              maxX: (w.center?.x ?? 0) + DEFAULT_WORLD_HALF_EXTENT,
              minZ: (w.center?.z ?? 0) - DEFAULT_WORLD_HALF_EXTENT,
              maxZ: (w.center?.z ?? 0) + DEFAULT_WORLD_HALF_EXTENT,
            };
          }

          const roots = proj.tilesCoveringWorldBox(bounds, m.mapzoomout);
          const stateByKey = new Map<string, (typeof states)[number]>();
          for (const st of states) {
            stateByKey.set(`${st.zoom}:${st.x}:${st.y}`, st);
          }
          const recordSet = new Set<string>();
          for (const rc of recordCoords) {
            recordSet.add(`${rc.zoom}:${rc.x}:${rc.y}`);
          }

          const mapOverride = deps.config.tiles.per_map[`${w.name}/${m.name}`];
          const map3d = isMap3d(m);
          const minZFor = (zoom: number, x: number, y: number): number => {
            const box = proj.tileWorldBoundingBox(x, y, zoom);
            const nearClaim = claimIndex.isNearClaim(
              w.name,
              box,
              deps.config.tiles.blocks_from_claim_is_wilderness
            );
            return resolveMinZ(
              deps.config.tiles,
              mapOverride,
              nearClaim ? 'claimed' : 'wilderness',
              map3d
            );
          };

          const matchesFilter =
            (!worldFilter || w.name === worldFilter) && (!mapFilter || m.name === mapFilter);

          let missingOrFailedCount = 0;
          for (const st of states) {
            const k = `${st.zoom}:${st.x}:${st.y}`;
            if (recordSet.has(k)) continue;
            missingOrFailedCount += 1;
            const rsn: NotDownloadedReason =
              st.exists === 0 || st.last_status === 404 ? 'missing_404' : 'checked_no_record';
            if (matchesFilter && (!reasonFilter || reasonFilter === rsn)) {
              allNotDownloaded.push({
                world: w.name,
                map: m.name,
                zoom: st.zoom,
                x: st.x,
                y: st.y,
                reason: rsn,
                lastChecked: st.last_checked,
                lastStatus: st.last_status,
                inQueue: queuedKeySet.has(`${w.name}\0${m.name}\0${st.zoom}\0${st.x}\0${st.y}`),
              });
            }
          }

          const seenUnprobed = new Set<string>();
          let unprobedCount = 0;

          for (const r of roots) {
            const k = `${m.mapzoomout}:${r.x}:${r.y}`;
            if (recordSet.has(k) || stateByKey.has(k) || seenUnprobed.has(k)) continue;
            seenUnprobed.add(k);
            unprobedCount += 1;
            if (matchesFilter && (!reasonFilter || reasonFilter === 'unprobed_root')) {
              allNotDownloaded.push({
                world: w.name,
                map: m.name,
                zoom: m.mapzoomout,
                x: r.x,
                y: r.y,
                reason: 'unprobed_root',
                lastChecked: null,
                lastStatus: null,
                inQueue: queuedKeySet.has(`${w.name}\0${m.name}\0${m.mapzoomout}\0${r.x}\0${r.y}`),
              });
            }
          }

          for (const rc of recordCoords) {
            if (rc.zoom <= 0) continue;
            for (const child of getChildTiles(rc.zoom, rc.x, rc.y)) {
              if (child.zoom < minZFor(child.zoom, child.x, child.y)) continue;
              const ck = `${child.zoom}:${child.x}:${child.y}`;
              if (recordSet.has(ck) || stateByKey.has(ck) || seenUnprobed.has(ck)) continue;
              seenUnprobed.add(ck);
              unprobedCount += 1;
              if (matchesFilter && (!reasonFilter || reasonFilter === 'unprobed_child')) {
                allNotDownloaded.push({
                  world: w.name,
                  map: m.name,
                  zoom: child.zoom,
                  x: child.x,
                  y: child.y,
                  reason: 'unprobed_child',
                  lastChecked: null,
                  lastStatus: null,
                  inQueue: queuedKeySet.has(
                    `${w.name}\0${m.name}\0${child.zoom}\0${child.x}\0${child.y}`
                  ),
                });
              }
            }
          }

          const mk = `${w.name}/${m.name}`;
          const recStats = recordStatsMap.get(mk);
          maps.push({
            world: w.name,
            worldTitle: w.title ?? w.name,
            map: m.name,
            mapTitle: m.title ?? m.name,
            mapzoomout: m.mapzoomout,
            expectedRootCount: roots.length,
            downloadedCount: recStats?.downloadedCount ?? recordCoords.length,
            versionCount: recStats?.versionCount ?? recordCoords.length,
            queuedCount: queuedCountByMap.get(mk) ?? 0,
            unprobedCount,
            missingOrFailedCount,
            notDownloadedCount: unprobedCount + missingOrFailedCount,
          });
        }
      }
    }

    return reply.send({
      capturedAt: liveSnap?.capturedAt ?? Date.now(),
      mode: liveSnap ? 'live' : 'standalone',
      dirtyQueueCount: liveSnap?.dirtyQueueCount ?? 0,
      activeSweepCount: liveSnap?.activeSweepCount ?? 0,
      discoveredMaps: liveSnap?.discoveredMaps ?? [],
      fullSweepNeededWorlds: liveSnap?.fullSweepNeededWorlds ?? [],
      pendingClaimReevalWorlds: liveSnap?.pendingClaimReevalWorlds ?? [],
      activeSweeps: liveSnap?.activeSweeps ?? [],
      maps,
      queued: queuedItems,
      queuedTruncated: queuedMatchCount > queuedItems.length || (liveSnap?.queuedTilesTruncated ?? false),
      notDownloaded: allNotDownloaded
        .sort((a, b) => {
          const order: Record<NotDownloadedReason, number> = {
            checked_no_record: 0,
            missing_404: 1,
            unprobed_root: 2,
            unprobed_child: 3,
          };
          if (order[a.reason] !== order[b.reason]) return order[a.reason] - order[b.reason];
          if (a.world !== b.world) return a.world.localeCompare(b.world);
          if (a.map !== b.map) return a.map.localeCompare(b.map);
          if (a.zoom !== b.zoom) return b.zoom - a.zoom;
          if (a.x !== b.x) return a.x - b.x;
          return a.y - b.y;
        })
        .slice(0, limit),
      notDownloadedTotal: allNotDownloaded.length,
      notDownloadedTruncated: allNotDownloaded.length > limit,
    });
  });

  let uiMode: 'static' | 'vite-dev' | 'disabled' = 'disabled';
  const staticRoot = resolveStaticRoot(deps.staticDir);
  if (staticRoot) {
    uiMode = 'static';
    await app.register(fastifyStatic, {
      root: staticRoot,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  } else if (deps.staticDir !== null && process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    uiMode = 'vite-dev';

    app.addHook('onClose', async () => {
      await vite.close();
    });

    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      reply.hijack();
      vite.middlewares(request.raw, reply.raw, () => {
        if (!reply.raw.writableEnded) {
          reply.raw.statusCode = 404;
          reply.raw.end('Not found');
        }
      });
    });
  } else if (deps.staticDir !== null) {
    deps.logger?.warn('dist/index.html not found; run "npm run build" to serve the web interface');
  }

  (app as FastifyInstance & { _skyeyeUiMode?: string })._skyeyeUiMode = uiMode;

  return app;
}

export async function startApiServer(
  deps: ApiServerDeps
): Promise<{ app: FastifyInstance; address: string }> {
  const app = await createApiServer(deps);
  const address = await app.listen({
    host: deps.config.frontend.host,
    port: deps.config.frontend.port,
  });
  const uiMode = (app as FastifyInstance & { _skyeyeUiMode?: string })._skyeyeUiMode ?? 'disabled';
  const browserUrl =
    deps.config.frontend.host === '0.0.0.0'
      ? `http://127.0.0.1:${deps.config.frontend.port}`
      : address;
  deps.logger?.info({ uiMode }, `Web interface listening at ${browserUrl}`);
  return { app, address };
}
