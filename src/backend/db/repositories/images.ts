import type { DbConnection } from '../connection';
import type { ImageKind } from '../../store/paths';

export interface ImageRow {
  kind: ImageKind;
  name: string;
  sha256: string;
  bytes: number;
  mime: string;
  first_seen: number;
}

export class ImageRepository {
  private readonly conn: DbConnection;

  constructor(conn: DbConnection) {
    this.conn = conn;
  }

  insertIfAbsent(row: {
    kind: ImageKind;
    name: string;
    sha256: string;
    bytes: number;
    mime: string;
    firstSeen: number;
  }): boolean {
    const res = this.conn.db
      .prepare(
        `INSERT OR IGNORE INTO image (kind, name, sha256, bytes, mime, first_seen)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(row.kind, row.name, row.sha256, row.bytes, row.mime, row.firstSeen);
    return res.changes > 0;
  }

  getByName(name: string): ImageRow | null {
    const row = this.conn.db
      .prepare('SELECT * FROM image WHERE name = ?')
      .get(name) as ImageRow | undefined;
    return row ?? null;
  }


  findLatestBySubjectPrefix(kind: ImageKind, subjectPrefix: string): ImageRow | null {
    const row = this.conn.db
      .prepare(
        `SELECT * FROM image
         WHERE kind = ? AND name LIKE ?
         ORDER BY first_seen DESC LIMIT 1`
      )
      .get(kind, `${subjectPrefix}.%`) as ImageRow | undefined;
    return row ?? null;
  }

}
