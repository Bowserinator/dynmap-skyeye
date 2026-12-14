import type { DbConnection } from '../connection';

export type EntityKind = 'marker' | 'area' | 'line' | 'circle';

export interface EntityInput {
  world: string;
  kind: EntityKind;
  setId: string;
  entityKey: string;
  contentHash: string;
  dataJson: string;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  icon: string | null;
}

export interface ActiveEntityRow {
  interval_id: number;
  record_id: number;
  world: string;
  kind: EntityKind;
  set_id: string;
  entity_key: string;
  content_hash: string;
  data_json: string;
  min_x: number;
  max_x: number;
  min_z: number;
  max_z: number;
  icon: string | null;
  valid_from: number;
  last_confirmed: number;
  valid_to: number | null;
}

export interface EntitySyncResult {
  unchanged: number;
  created: number;
  updated: number;
  closed: number;
  changedSetIds: string[];
}

function entityCompositeKey(kind: string, setId: string, entityKey: string): string {
  return `${kind}\0${setId}\0${entityKey}`;
}

export class EntityRepository {
  private readonly conn: DbConnection;

  constructor(conn: DbConnection) {
    this.conn = conn;
  }

  /**
   * Transactional interval-versioned sync for a world's complete marker/claim snapshot:
   * - Unchanged hash -> update last_confirmed
   * - Changed hash -> close old interval, insert record if needed, open new interval
   * - Missing -> close old interval
   * - New -> insert record if needed, open new interval
   */
  syncWorldEntities(world: string, observedAt: number, incoming: EntityInput[]): EntitySyncResult {
    return this.conn.transaction(() => {
      const openRows = this.conn.db
        .prepare(
          `SELECT ei.interval_id, ei.record_id, ei.kind, ei.set_id, ei.entity_key, ei.last_confirmed, er.content_hash
           FROM entity_interval ei
           JOIN entity_record er ON er.record_id = ei.record_id
           WHERE ei.world = ? AND ei.valid_to IS NULL`
        )
        .all(world) as Array<{
        interval_id: number;
        record_id: number;
        kind: EntityKind;
        set_id: string;
        entity_key: string;
        last_confirmed: number;
        content_hash: string;
      }>;

      const openByKey = new Map<string, (typeof openRows)[number]>();
      for (const row of openRows) {
        openByKey.set(entityCompositeKey(row.kind, row.set_id, row.entity_key), row);
      }

      const incomingByKey = new Map<string, EntityInput>();
      for (const item of incoming) {
        if (item.world !== world) continue;
        incomingByKey.set(entityCompositeKey(item.kind, item.setId, item.entityKey), item);
      }

      const stmtTouchConfirmed = this.conn.db.prepare(
        'UPDATE entity_interval SET last_confirmed = ? WHERE interval_id = ?'
      );
      const stmtCloseInterval = this.conn.db.prepare(
        'UPDATE entity_interval SET valid_to = ? WHERE interval_id = ?'
      );
      const stmtInsertRecord = this.conn.db.prepare(
        `INSERT OR IGNORE INTO entity_record
         (world, kind, set_id, entity_key, content_hash, data_json, min_x, max_x, min_z, max_z, icon)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const stmtFindRecordId = this.conn.db.prepare(
        `SELECT record_id FROM entity_record
         WHERE world = ? AND kind = ? AND set_id = ? AND entity_key = ? AND content_hash = ?`
      );
      const stmtInsertInterval = this.conn.db.prepare(
        `INSERT INTO entity_interval
         (world, kind, set_id, entity_key, record_id, valid_from, last_confirmed, valid_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
      );

      let unchanged = 0;
      let created = 0;
      let updated = 0;
      let closed = 0;
      const changedSets = new Set<string>();

      const getOrCreateRecordId = (item: EntityInput): number => {
        stmtInsertRecord.run(
          item.world,
          item.kind,
          item.setId,
          item.entityKey,
          item.contentHash,
          item.dataJson,
          item.minX,
          item.maxX,
          item.minZ,
          item.maxZ,
          item.icon
        );
        const found = stmtFindRecordId.get(
          item.world,
          item.kind,
          item.setId,
          item.entityKey,
          item.contentHash
        ) as { record_id: number } | undefined;
        if (!found) {
          throw new Error(`Failed to resolve entity_record for ${item.setId}/${item.entityKey}`);
        }
        return found.record_id;
      };

      for (const [key, existing] of openByKey.entries()) {
        const next = incomingByKey.get(key);
        if (!next) {
          stmtCloseInterval.run(observedAt, existing.interval_id);
          closed += 1;
          changedSets.add(existing.set_id);
          continue;
        }

        if (next.contentHash === existing.content_hash) {
          const nextConfirmed = Math.max(existing.last_confirmed, observedAt);
          if (nextConfirmed !== existing.last_confirmed) {
            stmtTouchConfirmed.run(nextConfirmed, existing.interval_id);
          }
          unchanged += 1;
        } else {
          stmtCloseInterval.run(observedAt, existing.interval_id);
          const recordId = getOrCreateRecordId(next);
          stmtInsertInterval.run(
            next.world,
            next.kind,
            next.setId,
            next.entityKey,
            recordId,
            observedAt,
            observedAt
          );
          updated += 1;
          changedSets.add(next.setId);
        }
      }

      for (const [key, next] of incomingByKey.entries()) {
        if (openByKey.has(key)) continue;
        const recordId = getOrCreateRecordId(next);
        stmtInsertInterval.run(
          next.world,
          next.kind,
          next.setId,
          next.entityKey,
          recordId,
          observedAt,
          observedAt
        );
        created += 1;
        changedSets.add(next.setId);
      }

      return {
        unchanged,
        created,
        updated,
        closed,
        changedSetIds: Array.from(changedSets),
      };
    });
  }

  queryAtTime(
    world: string,
    t: number,
    options?: {
      setIds?: string[];
      bbox?: { minX: number; maxX: number; minZ: number; maxZ: number };
    }
  ): ActiveEntityRow[] {
    const clauses: string[] = [
      'ei.world = ?',
      'ei.valid_from <= ?',
      '(ei.valid_to IS NULL OR ? < ei.valid_to)',
    ];
    const params: unknown[] = [world, t, t];

    if (options?.setIds && options.setIds.length > 0) {
      const placeholders = options.setIds.map(() => '?').join(', ');
      clauses.push(`ei.set_id IN (${placeholders})`);
      params.push(...options.setIds);
    }

    if (options?.bbox) {
      clauses.push('er.max_x >= ? AND er.min_x <= ? AND er.max_z >= ? AND er.min_z <= ?');
      params.push(options.bbox.minX, options.bbox.maxX, options.bbox.minZ, options.bbox.maxZ);
    }

    return this.conn.db
      .prepare(
        `SELECT ei.interval_id, ei.record_id, ei.world, ei.kind, ei.set_id, ei.entity_key,
                er.content_hash, er.data_json, er.min_x, er.max_x, er.min_z, er.max_z, er.icon,
                ei.valid_from, ei.last_confirmed, ei.valid_to
         FROM entity_interval ei
         JOIN entity_record er ON er.record_id = ei.record_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ei.set_id ASC, ei.entity_key ASC`
      )
      .all(...params) as ActiveEntityRow[];
  }

  getCurrentlyOpen(world: string, setIds?: string[]): ActiveEntityRow[] {
    const clauses = ['ei.world = ?', 'ei.valid_to IS NULL'];
    const params: unknown[] = [world];

    if (setIds && setIds.length > 0) {
      const placeholders = setIds.map(() => '?').join(', ');
      clauses.push(`ei.set_id IN (${placeholders})`);
      params.push(...setIds);
    }

    return this.conn.db
      .prepare(
        `SELECT ei.interval_id, ei.record_id, ei.world, ei.kind, ei.set_id, ei.entity_key,
                er.content_hash, er.data_json, er.min_x, er.max_x, er.min_z, er.max_z, er.icon,
                ei.valid_from, ei.last_confirmed, ei.valid_to
         FROM entity_interval ei
         JOIN entity_record er ON er.record_id = ei.record_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ei.set_id ASC, ei.entity_key ASC`
      )
      .all(...params) as ActiveEntityRow[];
  }

}
