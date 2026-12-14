import path from 'node:path';
import { z } from 'zod';
import { parseDuration } from '../../utils/duration';
import { DAY_MS, MINUTE_MS, SECOND_MS } from '../../utils/time';

const TWO_SECONDS_MS = 2 * SECOND_MS;
const FIVE_MINUTES_MS = 5 * MINUTE_MS;
const TEN_MINUTES_MS = 10 * MINUTE_MS;
const FIFTEEN_MINUTES_MS = 15 * MINUTE_MS;
const TWO_WEEKS_MS = 14 * DAY_MS;

const DurationInputSchema = z.union([z.string(), z.number()]).transform((val, ctx) => {
  try {
    return parseDuration(val);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : `Invalid duration: ${String(val)}`,
    });
    return z.NEVER;
  }
});

const BackoffSchema = z
  .object({
    initial: DurationInputSchema.default(TWO_SECONDS_MS),
    max: DurationInputSchema.default(FIVE_MINUTES_MS),
    factor: z.number().min(1).default(2),
    jitter: z.number().min(0).max(1).default(0.2),
  })
  .default({
    initial: TWO_SECONDS_MS,
    max: FIVE_MINUTES_MS,
    factor: 2,
    jitter: 0.2,
  });

const ServerSchema = z.object({
  url: z.string().url('server.url must be a valid HTTP(S) URL').transform((u) => u.replace(/\/+$/, '')),
  user_agent: z.string().min(1).default('DynmapSkyeye/0.1'),
  max_concurrent_requests: z.number().int().min(1).max(64).default(4),
  min_request_interval: DurationInputSchema.default(100),
  timeout: DurationInputSchema.default(20_000),
  backoff: BackoffSchema,
});

const WorldsSchema = z
  .object({
    whitelist: z.array(z.string()).default([]),
    blacklist: z.array(z.string()).default([]),
  })
  .default({ whitelist: [], blacklist: [] });

const MapsSchema = z
  .object({
    include: z.record(z.string(), z.array(z.string())).default({}),
    exclude: z.record(z.string(), z.array(z.string())).default({}),
  })
  .default({ include: {}, exclude: {} });

const SampleRateSchema = z
  .object({
    player_metadata: DurationInputSchema.default(TWO_SECONDS_MS),
    world_metadata: DurationInputSchema.default(MINUTE_MS),
    marker_metadata: DurationInputSchema.default(TEN_MINUTES_MS),
    player_head_images: DurationInputSchema.default(TWO_WEEKS_MS),
    marker_images: DurationInputSchema.default(TWO_WEEKS_MS),
    wilderness_world_tiles: DurationInputSchema.default(DAY_MS),
    claimed_world_tiles: DurationInputSchema.default(DAY_MS),
  })
  .default({
    player_metadata: TWO_SECONDS_MS,
    world_metadata: MINUTE_MS,
    marker_metadata: TEN_MINUTES_MS,
    player_head_images: TWO_WEEKS_MS,
    marker_images: TWO_WEEKS_MS,
    wilderness_world_tiles: DAY_MS,
    claimed_world_tiles: DAY_MS,
  });

const TileStorageSchema = z
  .object({
    mode: z.enum(['original', 'webp', 'avif', 'png']).default('original'),
    quality: z.number().int().min(1).max(100).optional(),
  })
  .default({ mode: 'original' });

const PerMapTileOverrideSchema = z.object({
  wilderness_min_z: z.number().int().min(0).optional(),
  claimed_min_z: z.number().int().min(0).optional(),
  wilderness_min_z_3d: z.number().int().min(0).optional(),
  claimed_min_z_3d: z.number().int().min(0).optional(),
});

const TilesSchema = z
  .object({
    wilderness_min_z: z.number().int().min(0).default(2),
    claimed_min_z: z.number().int().min(0).default(0),
    wilderness_min_z_3d: z.number().int().min(0).optional(),
    claimed_min_z_3d: z.number().int().min(0).optional(),
    blocks_from_claim_is_wilderness: z.number().min(0).default(256),
    claim_sets: z.array(z.string()).default(['flan.claims']),
    change_detection: z.enum(['events', 'head', 'hash', 'events+head']).default('events+head'),
    updates_retention: DurationInputSchema.default(FIVE_MINUTES_MS),
    storage: TileStorageSchema,
    per_map: z.record(z.string(), PerMapTileOverrideSchema).default({}),
  })
  .default({
    wilderness_min_z: 2,
    claimed_min_z: 0,
    blocks_from_claim_is_wilderness: 256,
    claim_sets: ['flan.claims'],
    change_detection: 'events+head',
    updates_retention: FIVE_MINUTES_MS,
    storage: { mode: 'original' },
    per_map: {},
  });

const DbSchema = z
  .object({
    db_path: z.string().min(1).default('./data'),
    image_path: z.string().min(1).default('./data/img'),
  })
  .default({
    db_path: './data',
    image_path: './data/img',
  });

const FrontendSchema = z
  .object({
    host: z.string().min(1).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(8772),
    tile_refresh_interval: DurationInputSchema.default(FIVE_MINUTES_MS),
    player_trail_window: DurationInputSchema.default(FIVE_MINUTES_MS),
  })
  .default({
    host: '127.0.0.1',
    port: 8772,
    tile_refresh_interval: FIVE_MINUTES_MS,
    player_trail_window: FIVE_MINUTES_MS,
  });

const MaintenanceSchema = z
  .object({
    tile_retention_versions: z.number().int().min(1).optional(),
    tile_retention_max_age: DurationInputSchema.optional(),
    prune_interval: DurationInputSchema.default(DAY_MS),
    wal_checkpoint_interval: DurationInputSchema.default(FIFTEEN_MINUTES_MS),
    vacuum_cron: z.string().min(1).optional(),
  })
  .default({
    prune_interval: DAY_MS,
    wal_checkpoint_interval: FIFTEEN_MINUTES_MS,
  });

export const RawConfigSchema = z.object({
  server: ServerSchema,
  worlds: WorldsSchema,
  maps: MapsSchema,
  sample_rate: SampleRateSchema,
  tiles: TilesSchema,
  db: DbSchema,
  frontend: FrontendSchema,
  maintenance: MaintenanceSchema,
});

export type SkyeyeConfig = z.infer<typeof RawConfigSchema>;

/**
 * Resolve relative db_path and image_path against baseDir (typically config.yaml's directory).
 */
export function resolveConfigPaths(config: SkyeyeConfig, baseDir: string): SkyeyeConfig {
  const absBase = path.resolve(baseDir);
  return {
    ...config,
    db: {
      db_path: path.resolve(absBase, config.db.db_path),
      image_path: path.resolve(absBase, config.db.image_path),
    },
  };
}

/**
 * Determine whether a world is permitted under whitelist / blacklist rules.
 * Blacklist always wins over whitelist.
 */
export function isWorldEnabled(config: SkyeyeConfig, worldName: string): boolean {
  if (config.worlds.blacklist.includes(worldName)) {
    return false;
  }
  if (config.worlds.whitelist.length === 0) {
    return true;
  }
  return config.worlds.whitelist.includes(worldName);
}

/**
 * Determine whether a map within an enabled world is permitted under maps.include / maps.exclude.
 */
export function isMapEnabled(config: SkyeyeConfig, worldName: string, mapName: string): boolean {
  if (!isWorldEnabled(config, worldName)) {
    return false;
  }
  const excluded = config.maps.exclude[worldName] ?? [];
  if (excluded.includes(mapName)) {
    return false;
  }
  const included = config.maps.include[worldName];
  if (included && included.length > 0) {
    return included.includes(mapName);
  }
  return true;
}
