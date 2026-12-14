import type { DbConnection } from '../connection';

export interface WorldStateRow {
  id: number;
  world: string;
  ts: number;
  server_time: number;
  has_storm: number;
  is_thundering: number;
  player_count: number;
  confighash: number;
}

export interface InsertWorldStateInput {
  world: string;
  ts: number;
  serverTime: number;
  hasStorm: boolean;
  isThundering: boolean;
  playerCount: number;
  confighash: number;
}

export class WorldStateRepository {
  private readonly conn: DbConnection;

  constructor(conn: DbConnection) {
    this.conn = conn;
  }

  insert(input: InsertWorldStateInput): number {
    const res = this.conn.db
      .prepare(
        `INSERT INTO world_state (world, ts, server_time, has_storm, is_thundering, player_count, confighash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.world,
        input.ts,
        input.serverTime,
        input.hasStorm ? 1 : 0,
        input.isThundering ? 1 : 0,
        input.playerCount,
        input.confighash
      );
    return Number(res.lastInsertRowid);
  }

  getLatest(world?: string): WorldStateRow | null {
    if (world) {
      const row = this.conn.db
        .prepare('SELECT * FROM world_state WHERE world = ? ORDER BY ts DESC, id DESC LIMIT 1')
        .get(world) as WorldStateRow | undefined;
      return row ?? null;
    }
    const row = this.conn.db
      .prepare('SELECT * FROM world_state ORDER BY ts DESC, id DESC LIMIT 1')
      .get() as WorldStateRow | undefined;
    return row ?? null;
  }

  getAtOrBefore(ts: number, world?: string): WorldStateRow | null {
    if (world) {
      const row = this.conn.db
        .prepare(
          'SELECT * FROM world_state WHERE world = ? AND ts <= ? ORDER BY ts DESC, id DESC LIMIT 1'
        )
        .get(world, ts) as WorldStateRow | undefined;
      return row ?? null;
    }
    const row = this.conn.db
      .prepare('SELECT * FROM world_state WHERE ts <= ? ORDER BY ts DESC, id DESC LIMIT 1')
      .get(ts) as WorldStateRow | undefined;
    return row ?? null;
  }

}
