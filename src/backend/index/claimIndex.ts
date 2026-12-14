import RBush, { type BBox } from 'rbush';
import type { WorldBoundingBox } from '../../utils/projection';
import type { ActiveEntityRow, EntityRepository } from '../db/repositories/entities';

export interface ClaimSpatialItem extends BBox {
  world: string;
  setId: string;
  entityKey: string;
  recordId: number;
}

export class ClaimSpatialIndex {
  private readonly trees = new Map<string, RBush<ClaimSpatialItem>>();
  private readonly claimSets: Set<string>;
  private readonly lastRebuiltAt = new Map<string, number>();

  constructor(claimSets: string[]) {
    this.claimSets = new Set(claimSets);
  }

  getClaimSets(): string[] {
    return Array.from(this.claimSets);
  }

  rebuildWorldFromRows(world: string, rows: ActiveEntityRow[], rebuiltAt: number = Date.now()): number {
    const tree = new RBush<ClaimSpatialItem>();
    const items: ClaimSpatialItem[] = [];

    for (const row of rows) {
      if (row.world !== world) continue;
      if (!this.claimSets.has(row.set_id)) continue;
      items.push({
        minX: Math.min(row.min_x, row.max_x),
        maxX: Math.max(row.min_x, row.max_x),
        minY: Math.min(row.min_z, row.max_z),
        maxY: Math.max(row.min_z, row.max_z),
        world: row.world,
        setId: row.set_id,
        entityKey: row.entity_key,
        recordId: row.record_id,
      });
    }

    tree.load(items);
    this.trees.set(world, tree);
    this.lastRebuiltAt.set(world, rebuiltAt);
    return items.length;
  }

  rebuildWorldFromDb(world: string, entityRepo: EntityRepository, rebuiltAt: number = Date.now()): number {
    const claimSetList = this.getClaimSets();
    if (claimSetList.length === 0) {
      return this.rebuildWorldFromRows(world, [], rebuiltAt);
    }
    const rows = entityRepo.getCurrentlyOpen(world, claimSetList);
    return this.rebuildWorldFromRows(world, rows, rebuiltAt);
  }

  /**
   * Check whether a world XZ bounding box is within `marginBlocks` of any claim bounding box.
   */
  isNearClaim(world: string, bbox: WorldBoundingBox, marginBlocks: number): boolean {
    const tree = this.trees.get(world);
    if (!tree) return false;
    const m = Math.max(0, marginBlocks);
    return tree.collides({
      minX: Math.min(bbox.minX, bbox.maxX) - m,
      maxX: Math.max(bbox.minX, bbox.maxX) + m,
      minY: Math.min(bbox.minZ, bbox.maxZ) - m,
      maxY: Math.max(bbox.minZ, bbox.maxZ) + m,
    });
  }

  search(world: string, bbox: WorldBoundingBox, marginBlocks = 0): ClaimSpatialItem[] {
    const tree = this.trees.get(world);
    if (!tree) return [];
    const m = Math.max(0, marginBlocks);
    return tree.search({
      minX: Math.min(bbox.minX, bbox.maxX) - m,
      maxX: Math.max(bbox.minX, bbox.maxX) + m,
      minY: Math.min(bbox.minZ, bbox.maxZ) - m,
      maxY: Math.max(bbox.minZ, bbox.maxZ) + m,
    });
  }

  count(world: string): number {
    return this.trees.get(world)?.all().length ?? 0;
  }

  getStats(): Array<{ world: string; claimCount: number; rebuiltAt: number | null }> {
    const out: Array<{ world: string; claimCount: number; rebuiltAt: number | null }> = [];
    for (const [world, tree] of this.trees.entries()) {
      out.push({
        world,
        claimCount: tree.all().length,
        rebuiltAt: this.lastRebuiltAt.get(world) ?? null,
      });
    }
    return out;
  }
}
