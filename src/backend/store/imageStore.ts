import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSubjectName } from '../../utils/strings';
import type { ImageRepository, ImageRow } from '../db/repositories/images';
import { resolveImageFilePath, type ImageKind } from './paths';

export function atomicWriteFileSync(targetPath: string, data: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function detectImageExtensionAndMime(
  data: Buffer,
  contentTypeHeader?: string | null
): { ext: string; mime: string } {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  if (data.length >= 6 && (data.subarray(0, 6).toString('ascii') === 'GIF89a' || data.subarray(0, 6).toString('ascii') === 'GIF87a')) {
    return { ext: 'gif', mime: 'image/gif' };
  }

  const ct = contentTypeHeader?.split(';')[0]?.trim().toLowerCase();
  if (ct === 'image/png') return { ext: 'png', mime: 'image/png' };
  if (ct === 'image/jpeg' || ct === 'image/jpg') return { ext: 'jpg', mime: 'image/jpeg' };
  if (ct === 'image/webp') return { ext: 'webp', mime: 'image/webp' };
  if (ct === 'image/svg+xml') return { ext: 'svg', mime: 'image/svg+xml' };
  return { ext: 'png', mime: ct || 'application/octet-stream' };
}

export class ImageStore {
  private readonly imageBasePath: string;
  private readonly imageRepo: ImageRepository;

  constructor(imageBasePath: string, imageRepo: ImageRepository) {
    this.imageBasePath = path.resolve(imageBasePath);
    this.imageRepo = imageRepo;
  }

  getBasePath(): string {
    return this.imageBasePath;
  }

  putImage(params: {
    kind: ImageKind;
    subject: string;
    bytes: Buffer;
    observedAt: number;
    contentType?: string | null;
  }): { row: ImageRow; isNewFile: boolean; filePath: string } {
    const sha256 = crypto.createHash('sha256').update(params.bytes).digest('hex');
    const sha8 = sha256.slice(0, 8);
    const { ext, mime } = detectImageExtensionAndMime(params.bytes, params.contentType);
    const safeSubject = normalizeSubjectName(params.subject);
    const name = `${safeSubject}.${sha8}.${ext}`;
    const filePath = resolveImageFilePath(this.imageBasePath, params.kind, name);

    const existing = this.imageRepo.getByName(name);
    let isNewFile = false;

    if (!fs.existsSync(filePath)) {
      atomicWriteFileSync(filePath, params.bytes);
      isNewFile = true;
    }

    if (!existing) {
      this.imageRepo.insertIfAbsent({
        kind: params.kind,
        name,
        sha256,
        bytes: params.bytes.length,
        mime,
        firstSeen: params.observedAt,
      });
    }

    const row = this.imageRepo.getByName(name)!;
    return { row, isNewFile, filePath };
  }


  existsOnDisk(kind: ImageKind, name: string): boolean {
    return fs.existsSync(resolveImageFilePath(this.imageBasePath, kind, name));
  }
}
