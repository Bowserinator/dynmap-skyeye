import type { SkyeyeConfig } from './schema';

/**
 * Resolution of the finest tile zoom level kept for each tile tier, accounting for map perspective.
 */

type TilesConfig = SkyeyeConfig['tiles'];
type PerMapOverride = TilesConfig['per_map'][string];

export type TileTier = 'wilderness' | 'claimed';

const WILDERNESS_3D_SHIFT = 1;

/**
 * Whether a map is viewed at an angle rather than straight down.
 */
export function isMap3d(map: { inclination?: number | null }): boolean {
  return typeof map.inclination === 'number' && map.inclination < 90 - 1e-6;
}

/**
 * Finest zoom level to keep for a tier. Per-map values win over global ones. When no explicit
 * 3D value is set, wilderness on 3D maps keeps one level coarser than the flat setting and
 * claimed areas keep the flat setting.
 */
export function resolveMinZ(
  tiles: TilesConfig,
  override: PerMapOverride | undefined,
  tier: TileTier,
  is3d: boolean
): number {
  const flatKey = tier === 'wilderness' ? 'wilderness_min_z' : 'claimed_min_z';
  if (!is3d) return override?.[flatKey] ?? tiles[flatKey];

  const key3d = tier === 'wilderness' ? 'wilderness_min_z_3d' : 'claimed_min_z_3d';
  const shift = tier === 'wilderness' ? WILDERNESS_3D_SHIFT : 0;
  const overrideFlat = override?.[flatKey];
  return (
    override?.[key3d] ??
    (overrideFlat !== undefined ? overrideFlat + shift : undefined) ??
    tiles[key3d] ??
    tiles[flatKey] + shift
  );
}
