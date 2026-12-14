import crypto from 'node:crypto';
import type { SkyeyeConfig } from '../config/schema';
import type { EntityInput, EntityRepository, EntitySyncResult } from '../db/repositories/entities';
import type { DynmapApiClient } from '../dynmap/client';
import type { DynmapMarkerFile } from '../dynmap/schemas';
import type { ClaimSpatialIndex } from '../index/claimIndex';
import type { AppLogger } from '../logger';
import type { ImageStore } from '../store/imageStore';
import type { ImageRepository } from '../db/repositories/images';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function hashEntityContent(kind: string, setId: string, entityKey: string, data: unknown): string {
  return crypto
    .createHash('sha256')
    .update(`${kind}\0${setId}\0${entityKey}\0${canonicalJson(data)}`)
    .digest('hex');
}

export function extractEntitiesFromMarkerFile(world: string, file: DynmapMarkerFile): EntityInput[] {
  const entities: EntityInput[] = [];

  for (const [setId, set] of Object.entries(file.sets)) {
    for (const [key, marker] of Object.entries(set.markers)) {
      entities.push({
        world,
        kind: 'marker',
        setId,
        entityKey: key,
        contentHash: hashEntityContent('marker', setId, key, marker),
        dataJson: JSON.stringify(marker),
        minX: marker.x,
        maxX: marker.x,
        minZ: marker.z,
        maxZ: marker.z,
        icon: marker.icon ?? null,
      });
    }

    for (const [key, area] of Object.entries(set.areas)) {
      const xs = area.x.length > 0 ? area.x : [0];
      const zs = area.z.length > 0 ? area.z : [0];
      entities.push({
        world,
        kind: 'area',
        setId,
        entityKey: key,
        contentHash: hashEntityContent('area', setId, key, area),
        dataJson: JSON.stringify(area),
        minX: Math.min(...xs),
        maxX: Math.max(...xs),
        minZ: Math.min(...zs),
        maxZ: Math.max(...zs),
        icon: null,
      });
    }

    for (const [key, line] of Object.entries(set.lines)) {
      const xs = line.x.length > 0 ? line.x : [0];
      const zs = line.z.length > 0 ? line.z : [0];
      entities.push({
        world,
        kind: 'line',
        setId,
        entityKey: key,
        contentHash: hashEntityContent('line', setId, key, line),
        dataJson: JSON.stringify(line),
        minX: Math.min(...xs),
        maxX: Math.max(...xs),
        minZ: Math.min(...zs),
        maxZ: Math.max(...zs),
        icon: null,
      });
    }

    for (const [key, circle] of Object.entries(set.circles)) {
      entities.push({
        world,
        kind: 'circle',
        setId,
        entityKey: key,
        contentHash: hashEntityContent('circle', setId, key, circle),
        dataJson: JSON.stringify(circle),
        minX: circle.x - Math.abs(circle.xr),
        maxX: circle.x + Math.abs(circle.xr),
        minZ: circle.z - Math.abs(circle.zr),
        maxZ: circle.z + Math.abs(circle.zr),
        icon: null,
      });
    }
  }

  return entities;
}

export interface MarkerIngestOutcome {
  world: string;
  observedAt: number;
  sync: EntitySyncResult;
  claimIndexRebuilt: boolean;
  claimCount: number;
  iconsFetched: number;
}

export class MarkerIngestor {
  private readonly config: SkyeyeConfig;
  private readonly dynmap: DynmapApiClient;
  private readonly entityRepo: EntityRepository;
  private readonly imageRepo: ImageRepository;
  private readonly imageStore: ImageStore;
  private readonly claimIndex: ClaimSpatialIndex;
  private readonly logger?: AppLogger;
  private readonly iconLastChecked = new Map<string, number>();
  private readonly initializedWorlds = new Set<string>();

  constructor(deps: {
    config: SkyeyeConfig;
    dynmap: DynmapApiClient;
    entityRepo: EntityRepository;
    imageRepo: ImageRepository;
    imageStore: ImageStore;
    claimIndex: ClaimSpatialIndex;
    logger?: AppLogger;
  }) {
    this.config = deps.config;
    this.dynmap = deps.dynmap;
    this.entityRepo = deps.entityRepo;
    this.imageRepo = deps.imageRepo;
    this.imageStore = deps.imageStore;
    this.claimIndex = deps.claimIndex;
    this.logger = deps.logger;
  }

  async ingestWorld(
    world: string,
    options?: { signal?: AbortSignal; now?: number; fetchIcons?: boolean }
  ): Promise<MarkerIngestOutcome> {
    const markerFile = await this.dynmap.getMarkers(world, options?.signal);
    const observedAt = options?.now ?? markerFile.timestamp ?? Date.now();
    return this.ingestMarkerFile(world, markerFile, observedAt, options);
  }

  async ingestMarkerFile(
    world: string,
    markerFile: DynmapMarkerFile,
    observedAt: number,
    options?: { signal?: AbortSignal; fetchIcons?: boolean }
  ): Promise<MarkerIngestOutcome> {
    const incoming = extractEntitiesFromMarkerFile(world, markerFile);
    const sync = this.entityRepo.syncWorldEntities(world, observedAt, incoming);

    const claimSetLookup = new Set(this.config.tiles.claim_sets);
    const claimsChanged = sync.changedSetIds.some((id) => claimSetLookup.has(id));
    const firstTime = !this.initializedWorlds.has(world);

    let claimIndexRebuilt = false;
    if (claimsChanged || firstTime) {
      this.claimIndex.rebuildWorldFromDb(world, this.entityRepo, observedAt);
      this.initializedWorlds.add(world);
      claimIndexRebuilt = true;
    }

    let iconsFetched = 0;
    if (options?.fetchIcons !== false) {
      const iconIds = new Set<string>();
      for (const item of incoming) {
        if (item.icon) iconIds.add(item.icon);
      }
      for (const iconId of iconIds) {
        const fetched = await this.ensureIcon(iconId, observedAt, options?.signal);
        if (fetched) iconsFetched += 1;
      }
    }

    const claimCount = this.claimIndex.count(world);
    this.logger?.debug(
      {
        world,
        unchanged: sync.unchanged,
        created: sync.created,
        updated: sync.updated,
        closed: sync.closed,
        claimIndexRebuilt,
        claimCount,
        iconsFetched,
      },
      'Marker ingestion completed'
    );

    return {
      world,
      observedAt,
      sync,
      claimIndexRebuilt,
      claimCount,
      iconsFetched,
    };
  }

  private async ensureIcon(
    iconId: string,
    now: number,
    signal?: AbortSignal
  ): Promise<boolean> {
    const refreshMs = this.config.sample_rate.marker_images;
    const lastChecked = this.iconLastChecked.get(iconId);
    if (lastChecked !== undefined && now - lastChecked < refreshMs) {
      return false;
    }

    const existing = this.imageRepo.findLatestBySubjectPrefix('marker', iconId);
    if (existing && now - existing.first_seen < refreshMs && this.imageStore.existsOnDisk('marker', existing.name)) {
      this.iconLastChecked.set(iconId, now);
      return false;
    }

    try {
      const res = await this.dynmap.getIcon(iconId, signal);
      this.imageStore.putImage({
        kind: 'marker',
        subject: iconId,
        bytes: res.body,
        observedAt: now,
        contentType: res.headers['content-type'] ?? null,
      });
      this.iconLastChecked.set(iconId, now);
      return true;
    } catch (err) {
      this.logger?.warn({ iconId, err }, 'Failed to fetch marker icon');
      this.iconLastChecked.set(iconId, now);
      return false;
    }
  }
}
