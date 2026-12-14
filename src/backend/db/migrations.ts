import type { SqliteDatabase } from './connection';

export interface Migration {
  version: number;
  name: string;
  up: (db: SqliteDatabase) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_skyeye_schema',
    up(db) {
      db.exec(`
        -- 6.1 Control
        CREATE TABLE IF NOT EXISTS sample_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          world TEXT,
          started_at INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('ok', 'unchanged', 'failed')),
          http_status INTEGER,
          error TEXT,
          bytes INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_sample_log_started_kind
          ON sample_log (started_at, kind);
        CREATE INDEX IF NOT EXISTS idx_sample_log_status
          ON sample_log (status, started_at);

        CREATE TABLE IF NOT EXISTS config_snapshot (
          confighash INTEGER PRIMARY KEY,
          first_seen INTEGER NOT NULL,
          json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ingest_cursor (
          world TEXT PRIMARY KEY,
          cursor_ms INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        -- 6.2 World state
        CREATE TABLE IF NOT EXISTS world_state (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          world TEXT NOT NULL DEFAULT 'world',
          ts INTEGER NOT NULL,
          server_time INTEGER NOT NULL,
          has_storm INTEGER NOT NULL,
          is_thundering INTEGER NOT NULL,
          player_count INTEGER NOT NULL,
          confighash INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_world_state_world_ts
          ON world_state (world, ts DESC);
        CREATE INDEX IF NOT EXISTS idx_world_state_ts
          ON world_state (ts DESC);

        -- 6.3 Markers and claims (interval-versioned)
        CREATE TABLE IF NOT EXISTS entity_record (
          record_id INTEGER PRIMARY KEY AUTOINCREMENT,
          world TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('marker', 'area', 'line', 'circle')),
          set_id TEXT NOT NULL,
          entity_key TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          data_json TEXT NOT NULL,
          min_x REAL NOT NULL,
          max_x REAL NOT NULL,
          min_z REAL NOT NULL,
          max_z REAL NOT NULL,
          icon TEXT,
          UNIQUE (world, kind, set_id, entity_key, content_hash)
        );

        CREATE TABLE IF NOT EXISTS entity_interval (
          interval_id INTEGER PRIMARY KEY AUTOINCREMENT,
          world TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('marker', 'area', 'line', 'circle')),
          set_id TEXT NOT NULL,
          entity_key TEXT NOT NULL,
          record_id INTEGER NOT NULL REFERENCES entity_record(record_id),
          valid_from INTEGER NOT NULL,
          last_confirmed INTEGER NOT NULL,
          valid_to INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_entity_interval_query
          ON entity_interval (world, valid_from, valid_to);
        CREATE INDEX IF NOT EXISTS idx_entity_interval_open
          ON entity_interval (world, kind, set_id, entity_key, valid_to);

        -- 6.4 Players
        CREATE TABLE IF NOT EXISTS player (
          player_id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE
        );

        CREATE TABLE IF NOT EXISTS player_skin (
          player_id INTEGER NOT NULL REFERENCES player(player_id),
          image_name TEXT NOT NULL,
          first_seen INTEGER NOT NULL,
          last_seen INTEGER NOT NULL,
          PRIMARY KEY (player_id, image_name)
        );

        CREATE TABLE IF NOT EXISTS player_track_chunk (
          chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
          player_id INTEGER NOT NULL REFERENCES player(player_id),
          world TEXT NOT NULL,
          t_start INTEGER NOT NULL,
          t_end INTEGER NOT NULL,
          n INTEGER NOT NULL,
          blob BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_player_track_range
          ON player_track_chunk (player_id, world, t_start, t_end);

        CREATE TABLE IF NOT EXISTS player_session (
          session_id INTEGER PRIMARY KEY AUTOINCREMENT,
          player_id INTEGER NOT NULL REFERENCES player(player_id),
          world TEXT NOT NULL,
          t_start INTEGER NOT NULL,
          t_end INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_player_session_range
          ON player_session (player_id, t_start, t_end);

        -- 6.5 Images
        CREATE TABLE IF NOT EXISTS image (
          kind TEXT NOT NULL CHECK (kind IN ('marker', 'player')),
          name TEXT PRIMARY KEY,
          sha256 TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          mime TEXT NOT NULL,
          first_seen INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_image_kind_sha
          ON image (kind, sha256);

        -- 6.6 Tiles
        CREATE TABLE IF NOT EXISTS tile_record (
          record_id INTEGER PRIMARY KEY AUTOINCREMENT,
          world TEXT NOT NULL,
          map TEXT NOT NULL,
          zoom INTEGER NOT NULL,
          x INTEGER NOT NULL,
          y INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          changed_at INTEGER NOT NULL,
          observed_at INTEGER NOT NULL,
          UNIQUE (world, map, zoom, x, y, sha256)
        );
        CREATE INDEX IF NOT EXISTS idx_tile_record_lookup
          ON tile_record (world, map, zoom, x, y, changed_at DESC);

        CREATE TABLE IF NOT EXISTS tile_state (
          world TEXT NOT NULL,
          map TEXT NOT NULL,
          zoom INTEGER NOT NULL,
          x INTEGER NOT NULL,
          y INTEGER NOT NULL,
          etag TEXT,
          last_modified TEXT,
          last_checked INTEGER NOT NULL,
          last_status INTEGER,
          "exists" INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (world, map, zoom, x, y)
        );

        -- 6.7 Heatmap
        CREATE TABLE IF NOT EXISTS heat_delta (
          world TEXT NOT NULL,
          bucket_start INTEGER NOT NULL,
          cell_x INTEGER NOT NULL,
          cell_z INTEGER NOT NULL,
          count INTEGER NOT NULL,
          PRIMARY KEY (world, bucket_start, cell_x, cell_z)
        );

        CREATE TABLE IF NOT EXISTS heat_checkpoint (
          world TEXT NOT NULL,
          as_of INTEGER NOT NULL,
          cell_x INTEGER NOT NULL,
          cell_z INTEGER NOT NULL,
          count INTEGER NOT NULL,
          PRIMARY KEY (world, as_of, cell_x, cell_z)
        );
      `);
    },
  },
  {
    version: 2,
    name: 'heatmap_progress_and_indexes',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS heat_progress (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          last_chunk_id INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_player_session_open
          ON player_session (t_end);

        CREATE INDEX IF NOT EXISTS idx_tile_state_world_map
          ON tile_state (world, map, zoom, x, y);
      `);
    },
  },
];

export function runMigrations(db: SqliteDatabase): { applied: number[]; currentVersion: number } {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all() as Array<{
    version: number;
  }>;
  const appliedSet = new Set(rows.map((r) => r.version));
  const newlyApplied: number[] = [];

  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
  );

  for (const migration of MIGRATIONS) {
    if (appliedSet.has(migration.version)) continue;
    const applyTx = db.transaction(() => {
      migration.up(db);
      insertMigration.run(migration.version, migration.name, Date.now());
    });
    applyTx();
    newlyApplied.push(migration.version);
  }

  const maxVersion =
    MIGRATIONS.length > 0 ? Math.max(...MIGRATIONS.map((m) => m.version)) : 0;

  return {
    applied: newlyApplied,
    currentVersion: maxVersion,
  };
}
