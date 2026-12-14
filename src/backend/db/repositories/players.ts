import type { DbConnection } from '../connection';

export interface PlayerRow {
  player_id: number;
  name: string;
}

export interface PlayerSkinRow {
  player_id: number;
  image_name: string;
  first_seen: number;
  last_seen: number;
}

export interface PlayerTrackChunkRow {
  chunk_id: number;
  player_id: number;
  world: string;
  t_start: number;
  t_end: number;
  n: number;
  blob: Buffer;
}

export interface PlayerSessionRow {
  session_id: number;
  player_id: number;
  world: string;
  t_start: number;
  t_end: number | null;
}

export class PlayerRepository {
  private readonly conn: DbConnection;

  constructor(conn: DbConnection) {
    this.conn = conn;
  }

  ensurePlayer(name: string): number {
    this.conn.db.prepare('INSERT OR IGNORE INTO player (name) VALUES (?)').run(name);
    const row = this.conn.db
      .prepare('SELECT player_id FROM player WHERE name = ?')
      .get(name) as { player_id: number };
    return row.player_id;
  }

  recordSkin(playerId: number, imageName: string, seenAt: number): void {
    this.conn.db
      .prepare(
        `INSERT INTO player_skin (player_id, image_name, first_seen, last_seen)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(player_id, image_name) DO UPDATE SET
           first_seen = MIN(player_skin.first_seen, excluded.first_seen),
           last_seen = MAX(player_skin.last_seen, excluded.last_seen)`
      )
      .run(playerId, imageName, seenAt, seenAt);
  }


  insertTrackChunk(params: {
    playerId: number;
    world: string;
    tStart: number;
    tEnd: number;
    n: number;
    blob: Buffer;
  }): number {
    const res = this.conn.db
      .prepare(
        `INSERT INTO player_track_chunk (player_id, world, t_start, t_end, n, blob)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(params.playerId, params.world, params.tStart, params.tEnd, params.n, params.blob);
    return Number(res.lastInsertRowid);
  }

  queryTrackChunks(playerId: number, world: string, fromMs: number, toMs: number): PlayerTrackChunkRow[] {
    return this.conn.db
      .prepare(
        `SELECT * FROM player_track_chunk
         WHERE player_id = ? AND world = ? AND t_end >= ? AND t_start <= ?
         ORDER BY t_start ASC`
      )
      .all(playerId, world, fromMs, toMs) as PlayerTrackChunkRow[];
  }

  insertSession(playerId: number, world: string, tStart: number, tEnd: number | null): number {
    const res = this.conn.db
      .prepare(
        `INSERT INTO player_session (player_id, world, t_start, t_end)
         VALUES (?, ?, ?, ?)`
      )
      .run(playerId, world, tStart, tEnd);
    return Number(res.lastInsertRowid);
  }

  getOpenSession(playerId: number): PlayerSessionRow | null {
    const row = this.conn.db
      .prepare(
        'SELECT * FROM player_session WHERE player_id = ? AND t_end IS NULL ORDER BY t_start DESC LIMIT 1'
      )
      .get(playerId) as PlayerSessionRow | undefined;
    return row ?? null;
  }

  getOnlinePlayerIdsAt(t: number): Set<number> {
    const rows = this.conn.db
      .prepare(
        `SELECT DISTINCT player_id FROM player_session
         WHERE t_start <= ? AND (t_end IS NULL OR t_end >= ?)`
      )
      .all(t, t) as Array<{ player_id: number }>;
    return new Set(rows.map((r) => r.player_id));
  }

  closeSession(sessionId: number, tEnd: number): void {
    this.conn.db
      .prepare('UPDATE player_session SET t_end = ? WHERE session_id = ?')
      .run(tEnd, sessionId);
  }

  closeAllOpenSessions(tEnd: number): number {
    const res = this.conn.db
      .prepare('UPDATE player_session SET t_end = ? WHERE t_end IS NULL')
      .run(tEnd);
    return res.changes;
  }

  listAllPlayers(): PlayerRow[] {
    return this.conn.db
      .prepare('SELECT * FROM player ORDER BY name ASC')
      .all() as PlayerRow[];
  }

  getLatestSkinAtOrBefore(playerId: number, t: number): PlayerSkinRow | null {
    const row = this.conn.db
      .prepare(
        `SELECT * FROM player_skin
         WHERE player_id = ? AND first_seen <= ?
         ORDER BY first_seen DESC LIMIT 1`
      )
      .get(playerId, t) as PlayerSkinRow | undefined;
    return row ?? null;
  }

  listTrackChunksNearTime(playerId: number, t: number, windowMs: number): PlayerTrackChunkRow[] {
    return this.conn.db
      .prepare(
        `SELECT * FROM player_track_chunk
         WHERE player_id = ? AND t_end >= ? AND t_start <= ?
         ORDER BY t_start ASC`
      )
      .all(playerId, t - windowMs, t + windowMs) as PlayerTrackChunkRow[];
  }

  getLastTrackChunkBefore(playerId: number, t: number): PlayerTrackChunkRow | null {
    const row = this.conn.db
      .prepare(
        `SELECT * FROM player_track_chunk
         WHERE player_id = ? AND t_start <= ?
         ORDER BY t_end DESC LIMIT 1`
      )
      .get(playerId, t) as PlayerTrackChunkRow | undefined;
    return row ?? null;
  }

  listUnprocessedChunks(afterChunkId: number, limit = 500): PlayerTrackChunkRow[] {
    return this.conn.db
      .prepare(
        `SELECT * FROM player_track_chunk
         WHERE chunk_id > ?
         ORDER BY chunk_id ASC LIMIT ?`
      )
      .all(afterChunkId, limit) as PlayerTrackChunkRow[];
  }

  listPlayersWithLatestSkin(): Array<{
    player_id: number;
    name: string;
    last_seen: number;
    skin: string | null;
  }> {
    return this.conn.db
      .prepare(
        `SELECT p.player_id, p.name,
                COALESCE(
                  (SELECT MAX(ptc.t_end) FROM player_track_chunk ptc
                   WHERE ptc.player_id = p.player_id),
                  (SELECT MAX(ps.last_seen) FROM player_skin ps
                   WHERE ps.player_id = p.player_id),
                  0
                ) AS last_seen,
                (SELECT ps.image_name FROM player_skin ps
                 WHERE ps.player_id = p.player_id
                 ORDER BY ps.last_seen DESC LIMIT 1) AS skin
         FROM player p
         ORDER BY p.name COLLATE NOCASE ASC`
      )
      .all() as Array<{
      player_id: number;
      name: string;
      last_seen: number;
      skin: string | null;
    }>;
  }

  queryPlayerTrackChunksAllWorlds(
    playerId: number,
    fromMs: number,
    toMs: number
  ): PlayerTrackChunkRow[] {
    return this.conn.db
      .prepare(
        `SELECT * FROM player_track_chunk
         WHERE player_id = ? AND t_end >= ? AND t_start <= ?
         ORDER BY t_start ASC`
      )
      .all(playerId, fromMs, toMs) as PlayerTrackChunkRow[];
  }

  queryWorldTrackChunks(
    world: string,
    fromMs: number,
    toMs: number,
    playerId?: number
  ): Array<PlayerTrackChunkRow & { player_name: string }> {
    const clauses = [
      'ptc.world = ?',
      'ptc.t_end >= ?',
      'ptc.t_start <= ?',
    ];
    const params: unknown[] = [world, fromMs, toMs];
    if (playerId !== undefined) {
      clauses.push('ptc.player_id = ?');
      params.push(playerId);
    }

    return this.conn.db
      .prepare(
        `SELECT ptc.*, p.name AS player_name
         FROM player_track_chunk ptc
         JOIN player p ON p.player_id = ptc.player_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ptc.player_id ASC, ptc.t_start ASC`
      )
      .all(...params) as Array<PlayerTrackChunkRow & { player_name: string }>;
  }

  queryOtherWorldTrackIntervals(
    world: string,
    fromMs: number,
    toMs: number,
    playerId?: number
  ): Array<{ player_id: number; t_start: number; t_end: number }> {
    const chunkClauses = ['world != ?', 't_end > ?', 't_start < ?'];
    const sessionClauses = ['world != ?', 't_end IS NOT NULL', 't_end > ?', 't_start < ?'];
    const chunkParams: unknown[] = [world, fromMs, toMs];
    const sessionParams: unknown[] = [world, fromMs, toMs];
    if (playerId !== undefined) {
      chunkClauses.push('player_id = ?');
      sessionClauses.push('player_id = ?');
      chunkParams.push(playerId);
      sessionParams.push(playerId);
    }

    return this.conn.db
      .prepare(
        `SELECT player_id, t_start, t_end FROM player_track_chunk WHERE ${chunkClauses.join(' AND ')}
         UNION ALL
         SELECT player_id, t_start, t_end FROM player_session WHERE ${sessionClauses.join(' AND ')}
         ORDER BY player_id ASC, t_start ASC`
      )
      .all(...chunkParams, ...sessionParams) as Array<{
      player_id: number;
      t_start: number;
      t_end: number;
    }>;
  }

  recoverDanglingSessions(fallbackEndTs: number): number {
    return this.conn.transaction(() => {
      const openSessions = this.conn.db
        .prepare('SELECT session_id, player_id, world, t_start FROM player_session WHERE t_end IS NULL')
        .all() as Array<{ session_id: number; player_id: number; world: string; t_start: number }>;

      if (openSessions.length === 0) return 0;

      const stmtLastChunk = this.conn.db.prepare(
        `SELECT MAX(t_end) AS max_end FROM player_track_chunk
         WHERE player_id = ? AND world = ? AND t_end >= ?`
      );
      const stmtClose = this.conn.db.prepare(
        'UPDATE player_session SET t_end = ? WHERE session_id = ?'
      );

      for (const s of openSessions) {
        const chunkRow = stmtLastChunk.get(s.player_id, s.world, s.t_start) as
          | { max_end: number | null }
          | undefined;
        const endTs = Math.max(s.t_start, chunkRow?.max_end ?? fallbackEndTs);
        stmtClose.run(endTs, s.session_id);
      }
      return openSessions.length;
    });
  }
}
