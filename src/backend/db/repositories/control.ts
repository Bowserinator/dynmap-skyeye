import type { DbConnection } from '../connection';
import type { SampleKind, SampleLogEntry, SampleStatus } from '../../http/client';

export interface SampleLogRow {
  id: number;
  kind: SampleKind;
  world: string | null;
  started_at: number;
  duration_ms: number;
  status: SampleStatus;
  http_status: number | null;
  error: string | null;
  bytes: number;
}

export interface ConfigSnapshotRow {
  confighash: number;
  first_seen: number;
  json: string;
}

export class ControlRepository {
  private readonly conn: DbConnection;

  constructor(conn: DbConnection) {
    this.conn = conn;
  }

  insertSampleLog(entry: SampleLogEntry): number {
    const res = this.conn.db
      .prepare(
        `INSERT INTO sample_log (kind, world, started_at, duration_ms, status, http_status, error, bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.kind,
        entry.world,
        entry.startedAt,
        entry.durationMs,
        entry.status,
        entry.httpStatus,
        entry.error,
        entry.bytes
      );
    return Number(res.lastInsertRowid);
  }


  saveConfigSnapshotIfAbsent(confighash: number, firstSeen: number, configObj: unknown): boolean {
    const json = JSON.stringify(configObj);
    const res = this.conn.db
      .prepare(
        `INSERT OR IGNORE INTO config_snapshot (confighash, first_seen, json)
         VALUES (?, ?, ?)`
      )
      .run(confighash, firstSeen, json);
    return res.changes > 0;
  }


  getLatestConfigSnapshot(): ConfigSnapshotRow | null {
    const row = this.conn.db
      .prepare('SELECT * FROM config_snapshot ORDER BY first_seen DESC LIMIT 1')
      .get() as ConfigSnapshotRow | undefined;
    return row ?? null;
  }

  getCursor(world: string): number | null {
    const row = this.conn.db
      .prepare('SELECT cursor_ms FROM ingest_cursor WHERE world = ?')
      .get(world) as { cursor_ms: number } | undefined;
    return row?.cursor_ms ?? null;
  }

  upsertCursor(world: string, cursorMs: number, updatedAt: number): void {
    this.conn.db
      .prepare(
        `INSERT INTO ingest_cursor (world, cursor_ms, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(world) DO UPDATE SET cursor_ms = excluded.cursor_ms, updated_at = excluded.updated_at`
      )
      .run(world, cursorMs, updatedAt);
  }

  getDataTimeBounds(): { minMs: number | null; maxMs: number | null } {
    const row = this.conn.db
      .prepare(
        `SELECT MIN(min_t) AS minMs, MAX(max_t) AS maxMs FROM (
           SELECT MIN(started_at) AS min_t, MAX(started_at) AS max_t FROM sample_log
           UNION ALL
           SELECT MIN(ts) AS min_t, MAX(ts) AS max_t FROM world_state
           UNION ALL
           SELECT MIN(t_start) AS min_t, MAX(t_end) AS max_t FROM player_track_chunk
           UNION ALL
           SELECT MIN(observed_at) AS min_t, MAX(observed_at) AS max_t FROM tile_record
         )`
      )
      .get() as { minMs: number | null; maxMs: number | null } | undefined;

    return {
      minMs: row?.minMs ?? null,
      maxMs: row?.maxMs ?? null,
    };
  }

  aggregateTimelineBuckets(options: {
    from: number;
    to: number;
    buckets: number;
    kinds?: SampleKind[];
  }): Array<{
    bucket: number;
    startMs: number;
    endMs: number;
    kind: SampleKind;
    ok: number;
    unchanged: number;
    failed: number;
  }> {
    const safeBuckets = Math.max(1, Math.min(2000, Math.floor(options.buckets)));
    const span = Math.max(1, options.to - options.from);
    const clauses = ['started_at >= ?', 'started_at <= ?'];
    const params: unknown[] = [options.from, options.to];

    if (options.kinds && options.kinds.length > 0) {
      clauses.push(`kind IN (${options.kinds.map(() => '?').join(', ')})`);
      params.push(...options.kinds);
    }

    const rows = this.conn.db
      .prepare(
        `SELECT
           MIN(? - 1, MAX(0, CAST((started_at - ?) * ? / ? AS INTEGER))) AS bucket_idx,
           kind,
           SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
           SUM(CASE WHEN status = 'unchanged' THEN 1 ELSE 0 END) AS unchanged,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM sample_log
         WHERE ${clauses.join(' AND ')}
         GROUP BY bucket_idx, kind
         ORDER BY bucket_idx ASC, kind ASC`
      )
      .all(safeBuckets, options.from, safeBuckets, span, ...params) as Array<{
      bucket_idx: number;
      kind: SampleKind;
      ok: number;
      unchanged: number;
      failed: number;
    }>;

    const bucketWidth = span / safeBuckets;
    return rows.map((r) => ({
      bucket: r.bucket_idx,
      startMs: Math.round(options.from + r.bucket_idx * bucketWidth),
      endMs: Math.round(options.from + (r.bucket_idx + 1) * bucketWidth),
      kind: r.kind,
      ok: r.ok,
      unchanged: r.unchanged,
      failed: r.failed,
    }));
  }

  /**
   * Summarize samples into buckets aligned to multiples of `bucketMs`, so results for the same
   * bucket size are identical regardless of the requested window. The window end is exclusive.
   */
  aggregateAlignedTimelineBuckets(options: {
    from: number;
    to: number;
    bucketMs: number;
    kinds?: SampleKind[];
  }): Array<{
    bucket: number;
    startMs: number;
    endMs: number;
    kind: SampleKind;
    ok: number;
    unchanged: number;
    failed: number;
  }> {
    const bucketMs = Math.max(1, Math.floor(options.bucketMs));
    const clauses = ['started_at >= ?', 'started_at < ?'];
    const params: unknown[] = [options.from, options.to];

    if (options.kinds && options.kinds.length > 0) {
      clauses.push(`kind IN (${options.kinds.map(() => '?').join(', ')})`);
      params.push(...options.kinds);
    }

    const rows = this.conn.db
      .prepare(
        `SELECT
           CAST(started_at / ? AS INTEGER) AS bucket_idx,
           kind,
           SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
           SUM(CASE WHEN status = 'unchanged' THEN 1 ELSE 0 END) AS unchanged,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM sample_log
         WHERE ${clauses.join(' AND ')}
         GROUP BY bucket_idx, kind
         ORDER BY bucket_idx ASC, kind ASC`
      )
      .all(bucketMs, ...params) as Array<{
      bucket_idx: number;
      kind: SampleKind;
      ok: number;
      unchanged: number;
      failed: number;
    }>;

    return rows.map((r) => ({
      bucket: r.bucket_idx,
      startMs: r.bucket_idx * bucketMs,
      endMs: (r.bucket_idx + 1) * bucketMs,
      kind: r.kind,
      ok: r.ok,
      unchanged: r.unchanged,
      failed: r.failed,
    }));
  }

  listAllCursors(): Array<{ world: string; cursor_ms: number; updated_at: number }> {
    return this.conn.db
      .prepare('SELECT world, cursor_ms, updated_at FROM ingest_cursor ORDER BY world ASC')
      .all() as Array<{ world: string; cursor_ms: number; updated_at: number }>;
  }

  getSampleStats(sinceMs?: number): {
    total: number;
    ok: number;
    unchanged: number;
    failed: number;
    failureRate: number;
  } {
    const rows = (
      sinceMs !== undefined
        ? this.conn.db
            .prepare('SELECT status, COUNT(*) as cnt FROM sample_log WHERE started_at >= ? GROUP BY status')
            .all(sinceMs)
        : this.conn.db.prepare('SELECT status, COUNT(*) as cnt FROM sample_log GROUP BY status').all()
    ) as Array<{ status: SampleStatus; cnt: number }>;

    const counts: Record<SampleStatus, number> = { ok: 0, unchanged: 0, failed: 0 };
    for (const r of rows) {
      counts[r.status] = r.cnt;
    }
    const total = counts.ok + counts.unchanged + counts.failed;
    return {
      total,
      ok: counts.ok,
      unchanged: counts.unchanged,
      failed: counts.failed,
      failureRate: total > 0 ? counts.failed / total : 0,
    };
  }
}
