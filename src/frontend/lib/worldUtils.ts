import type { SkyeyeMapMetadata, SkyeyeWorldMetadata, WorldsApiResponse } from '../types';

export function resolveWorldAndMap(
  worldsData: WorldsApiResponse,
  preferredWorld?: string | null,
  preferredMap?: string | null
): { world: SkyeyeWorldMetadata; map: SkyeyeMapMetadata } | null {
  const world =
    worldsData.worlds.find((w) => w.name === preferredWorld && w.maps.length > 0) ??
    worldsData.worlds.find((w) => w.name === worldsData.defaultworld && w.maps.length > 0) ??
    worldsData.worlds.find((w) => w.maps.length > 0);
  if (!world) return null;
  const map =
    world.maps.find((m) => m.name === preferredMap) ??
    world.maps.find((m) => m.name === worldsData.defaultmap) ??
    world.maps[0];
  return map ? { world, map } : null;
}
