import type { DbConnection } from '../connection';

export interface HeatCell {
  cell_x: number;
  cell_z: number;
  count: number;
}

export class HeatmapRepository {
  private readonly conn: DbConnection;

  constructor(conn: DbConnection) {
    this.conn = conn;
  }

  addDelta(world: string, bucketStart: number, cellX: number, cellZ: number, delta: number): void {
    this.conn.db
      .prepare(
        `INSERT INTO heat_delta (world, bucket_start, cell_x, cell_z, count)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(world, bucket_start, cell_x, cell_z)
         DO UPDATE SET count = heat_delta.count + excluded.count`
      )
      .run(world, bucketStart, cellX, cellZ, delta);
  }

  upsertCheckpoint(world: string, asOf: number, cellX: number, cellZ: number, count: number): void {
    this.conn.db
      .prepare(
        `INSERT INTO heat_checkpoint (world, as_of, cell_x, cell_z, count)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(world, as_of, cell_x, cell_z)
         DO UPDATE SET count = excluded.count`
      )
      .run(world, asOf, cellX, cellZ, count);
  }

  queryHeatAt(world: string, t: number): HeatCell[] {
    const latestCp = this.conn.db
      .prepare(
        'SELECT MAX(as_of) AS as_of FROM heat_checkpoint WHERE world = ? AND as_of <= ?'
      )
      .get(world, t) as { as_of: number | null } | undefined;

    const cpAsOf = latestCp?.as_of ?? -1;

    if (cpAsOf < 0) {
      return this.conn.db
        .prepare(
          `SELECT cell_x, cell_z, SUM(count) AS count
           FROM heat_delta
           WHERE world = ? AND bucket_start <= ?
           GROUP BY cell_x, cell_z`
        )
        .all(world, t) as HeatCell[];
    }

    return this.conn.db
      .prepare(
        `SELECT cell_x, cell_z, SUM(count) AS count FROM (
           SELECT cell_x, cell_z, count FROM heat_checkpoint WHERE world = ? AND as_of = ?
           UNION ALL
           SELECT cell_x, cell_z, count FROM heat_delta WHERE world = ? AND bucket_start > ? AND bucket_start <= ?
         ) GROUP BY cell_x, cell_z`
      )
      .all(world, cpAsOf, world, cpAsOf, t) as HeatCell[];
  }

  getLastProcessedChunkId(): number {
    const row = this.conn.db
      .prepare('SELECT last_chunk_id FROM heat_progress WHERE id = 1')
      .get() as { last_chunk_id: number } | undefined;
    return row?.last_chunk_id ?? 0;
  }

  setLastProcessedChunkId(lastChunkId: number, updatedAt: number): void {
    this.conn.db
      .prepare(
        `INSERT INTO heat_progress (id, last_chunk_id, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_chunk_id = excluded.last_chunk_id,
           updated_at = excluded.updated_at`
      )
      .run(lastChunkId, updatedAt);
  }

  listWorldsWithDeltas(): string[] {
    const rows = this.conn.db
      .prepare('SELECT DISTINCT world FROM heat_delta')
      .all() as Array<{ world: string }>;
    return rows.map((r) => r.world);
  }

  getCheckpointWatermark(world: string): number | null {
    const row = this.conn.db
      .prepare('SELECT MAX(as_of) AS as_of FROM heat_checkpoint WHERE world = ?')
      .get(world) as { as_of: number | null } | undefined;
    return row?.as_of ?? null;
  }

  getDeltaTimeRange(world: string): { minBucket: number | null; maxBucket: number | null } {
    const row = this.conn.db
      .prepare(
        'SELECT MIN(bucket_start) AS minBucket, MAX(bucket_start) AS maxBucket FROM heat_delta WHERE world = ?'
      )
      .get(world) as { minBucket: number | null; maxBucket: number | null } | undefined;
    return row ?? { minBucket: null, maxBucket: null };
  }
}
