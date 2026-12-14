import type { DbConnection } from '../connection';

export interface TileRecordRow {
  record_id: number;
  world: string;
  map: string;
  zoom: number;
  x: number;
  y: number;
  sha256: string;
  bytes: number;
  changed_at: number;
  observed_at: number;
}

export interface TileStateRow {
  world: string;
  map: string;
  zoom: number;
  x: number;
  y: number;
  etag: string | null;
  last_modified: string | null;
  last_checked: number;
  last_status: number | null;
  exists: number;
}

export class TileRepository {
  private readonly conn: DbConnection;

  constructor(conn: DbConnection) {
    this.conn = conn;
  }

  insertRecordIfNew(params: {
    world: string;
    map: string;
    zoom: number;
    x: number;
    y: number;
    sha256: string;
    bytes: number;
    changedAt: number;
    observedAt: number;
  }): { recordId: number; inserted: boolean } {
    return this.conn.transaction(() => {
      const res = this.conn.db
        .prepare(
          `INSERT OR IGNORE INTO tile_record
           (world, map, zoom, x, y, sha256, bytes, changed_at, observed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.world,
          params.map,
          params.zoom,
          params.x,
          params.y,
          params.sha256,
          params.bytes,
          params.changedAt,
          params.observedAt
        );

      if (res.changes > 0) {
        return { recordId: Number(res.lastInsertRowid), inserted: true };
      }

      const existing = this.conn.db
        .prepare(
          `SELECT record_id FROM tile_record
           WHERE world = ? AND map = ? AND zoom = ? AND x = ? AND y = ? AND sha256 = ?`
        )
        .get(params.world, params.map, params.zoom, params.x, params.y, params.sha256) as {
        record_id: number;
      };
      return { recordId: existing.record_id, inserted: false };
    });
  }

  getLatestRecord(world: string, map: string, zoom: number, x: number, y: number): TileRecordRow | null {
    const row = this.conn.db
      .prepare(
        `SELECT * FROM tile_record
         WHERE world = ? AND map = ? AND zoom = ? AND x = ? AND y = ?
         ORDER BY changed_at DESC, record_id DESC LIMIT 1`
      )
      .get(world, map, zoom, x, y) as TileRecordRow | undefined;
    return row ?? null;
  }

  getRecordAtOrBefore(
    world: string,
    map: string,
    zoom: number,
    x: number,
    y: number,
    t: number
  ): TileRecordRow | null {
    const row = this.conn.db
      .prepare(
        `SELECT * FROM tile_record
         WHERE world = ? AND map = ? AND zoom = ? AND x = ? AND y = ? AND changed_at <= ?
         ORDER BY changed_at DESC, record_id DESC LIMIT 1`
      )
      .get(world, map, zoom, x, y, t) as TileRecordRow | undefined;
    return row ?? null;
  }

  upsertTileState(state: {
    world: string;
    map: string;
    zoom: number;
    x: number;
    y: number;
    etag: string | null;
    lastModified: string | null;
    lastChecked: number;
    lastStatus: number | null;
    exists: boolean;
  }): void {
    this.conn.db
      .prepare(
        `INSERT INTO tile_state
         (world, map, zoom, x, y, etag, last_modified, last_checked, last_status, "exists")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(world, map, zoom, x, y) DO UPDATE SET
           etag = excluded.etag,
           last_modified = excluded.last_modified,
           last_checked = excluded.last_checked,
           last_status = excluded.last_status,
           "exists" = excluded."exists"`
      )
      .run(
        state.world,
        state.map,
        state.zoom,
        state.x,
        state.y,
        state.etag,
        state.lastModified,
        state.lastChecked,
        state.lastStatus,
        state.exists ? 1 : 0
      );
  }

  getTileState(world: string, map: string, zoom: number, x: number, y: number): TileStateRow | null {
    const row = this.conn.db
      .prepare(
        'SELECT * FROM tile_state WHERE world = ? AND map = ? AND zoom = ? AND x = ? AND y = ?'
      )
      .get(world, map, zoom, x, y) as TileStateRow | undefined;
    return row ?? null;
  }

  listTileStates(world: string, map: string): TileStateRow[] {
    return this.conn.db
      .prepare('SELECT * FROM tile_state WHERE world = ? AND map = ?')
      .all(world, map) as TileStateRow[];
  }

  listKnownTileCoords(
    world: string,
    map: string
  ): Array<{ zoom: number; x: number; y: number }> {
    return this.conn.db
      .prepare(
        `SELECT DISTINCT zoom, x, y FROM tile_state WHERE world = ? AND map = ? AND "exists" = 1
         UNION
         SELECT DISTINCT zoom, x, y FROM tile_record WHERE world = ? AND map = ?`
      )
      .all(world, map, world, map) as Array<{ zoom: number; x: number; y: number }>;
  }

  listDownloadedTileCoords(
    world: string,
    map: string
  ): Array<{ zoom: number; x: number; y: number }> {
    return this.conn.db
      .prepare('SELECT DISTINCT zoom, x, y FROM tile_record WHERE world = ? AND map = ?')
      .all(world, map) as Array<{ zoom: number; x: number; y: number }>;
  }

  listMapRecordStats(): Array<{
    world: string;
    map: string;
    downloadedCount: number;
    versionCount: number;
  }> {
    return this.conn.db
      .prepare(
        `SELECT world, map,
                COUNT(DISTINCT zoom || ':' || x || ':' || y) AS downloadedCount,
                COUNT(*) AS versionCount
         FROM tile_record
         GROUP BY world, map`
      )
      .all() as Array<{
      world: string;
      map: string;
      downloadedCount: number;
      versionCount: number;
    }>;
  }


  listPrunableRecords(options: {
    keepLatestVersions?: number;
    olderThanMs?: number;
  }): TileRecordRow[] {
    const keep = Math.max(1, Math.floor(options.keepLatestVersions ?? 1));
    const clauses = ['ranked.rn > ?'];
    const params: unknown[] = [keep];

    if (options.olderThanMs !== undefined) {
      clauses.push('ranked.changed_at < ?');
      params.push(options.olderThanMs);
    }

    return this.conn.db
      .prepare(
        `SELECT record_id, world, map, zoom, x, y, sha256, bytes, changed_at, observed_at
         FROM (
           SELECT *, ROW_NUMBER() OVER (
             PARTITION BY world, map, zoom, x, y
             ORDER BY changed_at DESC, record_id DESC
           ) AS rn
           FROM tile_record
         ) ranked
         WHERE ${clauses.join(' AND ')}
         ORDER BY ranked.record_id ASC`
      )
      .all(...params) as TileRecordRow[];
  }

  deleteRecordsByIds(recordIds: number[]): number {
    if (recordIds.length === 0) return 0;
    return this.conn.transaction(() => {
      const stmt = this.conn.db.prepare('DELETE FROM tile_record WHERE record_id = ?');
      let deleted = 0;
      for (const id of recordIds) {
        deleted += stmt.run(id).changes;
      }
      return deleted;
    });
  }
}
