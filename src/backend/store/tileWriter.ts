import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { TileRepository } from '../db/repositories/tiles';
import { atomicWriteFileSync } from './imageStore';
import { resolveTileFilePath } from './paths';

export type TileStorageMode = 'original' | 'webp' | 'avif' | 'png';

export interface TileStorageConfig {
  mode: TileStorageMode;
  quality?: number;
}

export class TileWriter {
  private readonly imageBasePath: string;
  private readonly tileRepo: TileRepository;
  private readonly storage: TileStorageConfig;

  constructor(imageBasePath: string, tileRepo: TileRepository, storage: TileStorageConfig) {
    this.imageBasePath = path.resolve(imageBasePath);
    this.tileRepo = tileRepo;
    this.storage = storage;
  }

  getStorageExtension(sourceExt: string): string {
    if (this.storage.mode === 'original') {
      return sourceExt.replace(/^\./, '');
    }
    return this.storage.mode;
  }

  async writeTile(params: {
    world: string;
    map: string;
    zoom: number;
    x: number;
    y: number;
    sourceExt: string;
    originalBytes: Buffer;
    changedAt: number;
    observedAt: number;
  }): Promise<{ recordId: number; inserted: boolean; sha256: string; filePath: string; storedBytes: number }> {
    const sha256 = crypto.createHash('sha256').update(params.originalBytes).digest('hex');

    const latest = this.tileRepo.getLatestRecord(
      params.world,
      params.map,
      params.zoom,
      params.x,
      params.y
    );

    const ext = this.getStorageExtension(params.sourceExt);

    if (latest && latest.sha256 === sha256) {
      const existingPath = resolveTileFilePath(this.imageBasePath, {
        world: params.world,
        map: params.map,
        zoom: params.zoom,
        x: params.x,
        y: params.y,
        recordId: latest.record_id,
        ext,
      });
      return {
        recordId: latest.record_id,
        inserted: false,
        sha256,
        filePath: existingPath,
        storedBytes: latest.bytes,
      };
    }

    let outputBytes = params.originalBytes;
    if (this.storage.mode === 'webp') {
      outputBytes = await sharp(params.originalBytes)
        .webp({ quality: this.storage.quality ?? 85 })
        .toBuffer();
    } else if (this.storage.mode === 'avif') {
      outputBytes = await sharp(params.originalBytes)
        .avif({ quality: this.storage.quality ?? 65 })
        .toBuffer();
    } else if (this.storage.mode === 'png') {
      outputBytes = await sharp(params.originalBytes).png().toBuffer();
    }

    const { recordId, inserted } = this.tileRepo.insertRecordIfNew({
      world: params.world,
      map: params.map,
      zoom: params.zoom,
      x: params.x,
      y: params.y,
      sha256,
      bytes: outputBytes.length,
      changedAt: params.changedAt,
      observedAt: params.observedAt,
    });

    const filePath = resolveTileFilePath(this.imageBasePath, {
      world: params.world,
      map: params.map,
      zoom: params.zoom,
      x: params.x,
      y: params.y,
      recordId,
      ext,
    });

    if (!fs.existsSync(filePath)) {
      atomicWriteFileSync(filePath, outputBytes);
    }

    return {
      recordId,
      inserted,
      sha256,
      filePath,
      storedBytes: outputBytes.length,
    };
  }

  resolveTilePathAtOrBefore(params: {
    world: string;
    map: string;
    zoom: number;
    x: number;
    y: number;
    sourceExt: string;
    t: number;
  }): { recordId: number; changedAt: number; ext: string; filePath: string } | null {
    const rec = this.tileRepo.getRecordAtOrBefore(
      params.world,
      params.map,
      params.zoom,
      params.x,
      params.y,
      params.t
    );
    if (!rec) return null;

    const ext = this.getStorageExtension(params.sourceExt);
    const filePath = resolveTileFilePath(this.imageBasePath, {
      world: params.world,
      map: params.map,
      zoom: params.zoom,
      x: params.x,
      y: params.y,
      recordId: rec.record_id,
      ext,
    });
    if (!fs.existsSync(filePath)) return null;

    return {
      recordId: rec.record_id,
      changedAt: rec.changed_at,
      ext,
      filePath,
    };
  }

}
