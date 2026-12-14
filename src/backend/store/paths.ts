import path from 'node:path';
import { computeTileDir } from '../../utils/tiles';

export type ImageKind = 'marker' | 'player';

/**
 * Derive image file path purely from DB columns (`kind`, `name`) and `image_path`.
 * Relocating `image_path` requires no DB updates.
 */
export function resolveImageFilePath(
  imageBasePath: string,
  kind: ImageKind,
  name: string
): string {
  const folder = kind === 'marker' ? 'markers' : 'players';
  return path.join(path.resolve(imageBasePath), folder, name);
}

/**
 * Derive tile file path purely from DB columns + `image_path` + storage ext:
 * <image_path>/tiles/<world>/<map>/<zoom>/<dir>/<x>_<y>.<record_id>.<ext>
 */
export function resolveTileFilePath(
  imageBasePath: string,
  params: {
    world: string;
    map: string;
    zoom: number;
    x: number;
    y: number;
    recordId: number;
    ext: string;
  }
): string {
  const dir = computeTileDir(params.x, params.y);
  const cleanExt = params.ext.replace(/^\./, '');
  const filename = `${params.x}_${params.y}.${params.recordId}.${cleanExt}`;
  return path.join(
    path.resolve(imageBasePath),
    'tiles',
    params.world,
    params.map,
    String(params.zoom),
    dir,
    filename
  );
}
