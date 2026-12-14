import type { DbConnection } from '../connection';
import { ControlRepository } from './control';
import { WorldStateRepository } from './worldState';
import { EntityRepository } from './entities';
import { PlayerRepository } from './players';
import { ImageRepository } from './images';
import { TileRepository } from './tiles';
import { HeatmapRepository } from './heatmap';

export interface Repositories {
  control: ControlRepository;
  worldState: WorldStateRepository;
  entities: EntityRepository;
  players: PlayerRepository;
  images: ImageRepository;
  tiles: TileRepository;
  heatmap: HeatmapRepository;
}

export function createRepositories(conn: DbConnection): Repositories {
  return {
    control: new ControlRepository(conn),
    worldState: new WorldStateRepository(conn),
    entities: new EntityRepository(conn),
    players: new PlayerRepository(conn),
    images: new ImageRepository(conn),
    tiles: new TileRepository(conn),
    heatmap: new HeatmapRepository(conn),
  };
}

export * from './control';
export * from './worldState';
export * from './entities';
export * from './players';
export * from './images';
export * from './tiles';
export * from './heatmap';
