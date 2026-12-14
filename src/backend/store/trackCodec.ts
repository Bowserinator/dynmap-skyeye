import zlib from 'node:zlib';

/**
 * Track chunk codec:
 * Encodes player samples (ts, x, y, z, health, armor) using:
 *   - 1000x fixed-point position quantization (millimeter precision)
 *   - 100x fixed-point health/armor quantization
 *   - Delta + ZigZag varint encoding
 *   - Repeat op for stationary/unchanged samples
 *   - zstd compression (Node built-in if available) with brotli fallback
 */

export interface TrackSample {
  ts: number; // integer ms
  x: number;
  y: number;
  z: number;
  health: number;
  armor: number;
}

const CODEC_VERSION = 1;
const COMPRESS_ZSTD = 1;
const COMPRESS_BROTLI = 2;

const OP_DELTA = 0;
const OP_REPEAT_SAME_DT = 1;
const OP_REPEAT_VAR_DT = 2;

const POS_SCALE = 1000;
const STAT_SCALE = 100;

type ZstdFns = {
  zstdCompressSync?: (buf: Buffer) => Buffer;
  zstdDecompressSync?: (buf: Buffer) => Buffer;
};

const zlibMaybeZstd = zlib as unknown as ZstdFns;

export function hasNativeZstd(): boolean {
  return (
    typeof zlibMaybeZstd.zstdCompressSync === 'function' &&
    typeof zlibMaybeZstd.zstdDecompressSync === 'function'
  );
}

class ByteWriter {
  private buf: number[] = [];

  writeU8(v: number): void {
    this.buf.push(v & 0xff);
  }

  writeU64(v: number): void {
    const tmp = Buffer.allocUnsafe(8);
    tmp.writeBigUInt64LE(BigInt(Math.max(0, Math.round(v))), 0);
    for (let i = 0; i < 8; i++) this.buf.push(tmp[i]);
  }

  writeUVarint(value: number): void {
    let v = BigInt(value);
    if (v < 0n) {
      throw new Error(`writeUVarint expects non-negative integer, got ${value}`);
    }
    while (v >= 0x80n) {
      this.buf.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    this.buf.push(Number(v));
  }

  writeSVarint(value: number): void {
    const v = BigInt(value);
    const zigzag = v >= 0n ? v << 1n : ((-v) << 1n) - 1n;
    let u = zigzag;
    while (u >= 0x80n) {
      this.buf.push(Number((u & 0x7fn) | 0x80n));
      u >>= 7n;
    }
    this.buf.push(Number(u));
  }

  toBuffer(): Buffer {
    return Buffer.from(this.buf);
  }
}

class ByteReader {
  private offset = 0;
  private readonly buf: Buffer;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  readU8(): number {
    if (this.offset >= this.buf.length) throw new Error('Unexpected EOF reading u8');
    return this.buf[this.offset++];
  }

  readU64(): number {
    if (this.offset + 8 > this.buf.length) throw new Error('Unexpected EOF reading u64');
    const val = this.buf.readBigUInt64LE(this.offset);
    this.offset += 8;
    return Number(val);
  }

  readUVarint(): number {
    let result = 0n;
    let shift = 0n;
    while (true) {
      if (this.offset >= this.buf.length) throw new Error('Unexpected EOF reading varint');
      const byte = BigInt(this.buf[this.offset++]);
      result |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) break;
      shift += 7n;
    }
    return Number(result);
  }

  readSVarint(): number {
    let u = 0n;
    let shift = 0n;
    while (true) {
      if (this.offset >= this.buf.length) throw new Error('Unexpected EOF reading svarint');
      const byte = BigInt(this.buf[this.offset++]);
      u |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) break;
      shift += 7n;
    }
    const signed = (u & 1n) === 0n ? u >> 1n : -((u >> 1n) + 1n);
    return Number(signed);
  }
}

function quantize(samples: TrackSample[]) {
  return samples.map((s) => ({
    ts: Math.round(s.ts),
    x: Math.round(s.x * POS_SCALE),
    y: Math.round(s.y * POS_SCALE),
    z: Math.round(s.z * POS_SCALE),
    health: Math.round(s.health * STAT_SCALE),
    armor: Math.round(s.armor * STAT_SCALE),
  }));
}

export function encodeTrackChunk(samples: TrackSample[]): Buffer {
  if (samples.length === 0) {
    throw new Error('Cannot encode empty track chunk');
  }

  const q = quantize(samples);
  const w = new ByteWriter();
  w.writeU8(CODEC_VERSION);
  w.writeUVarint(q.length);

  // Sample 0 baseline
  const first = q[0];
  w.writeU64(first.ts);
  w.writeSVarint(first.x);
  w.writeSVarint(first.y);
  w.writeSVarint(first.z);
  w.writeSVarint(first.health);
  w.writeSVarint(first.armor);

  let prev = first;
  let prevDt = 0;
  let i = 1;

  while (i < q.length) {
    const cur = q[i];
    const isStationary =
      cur.x === prev.x &&
      cur.y === prev.y &&
      cur.z === prev.z &&
      cur.health === prev.health &&
      cur.armor === prev.armor;

    if (isStationary) {
      const firstDt = cur.ts - prev.ts;
      // Check if consecutive stationary samples share the same dt (and if prevDt was established, or firstDt)
      const targetDt = prevDt > 0 ? prevDt : firstDt;
      let sameDtCount = 0;
      let scanTs = prev.ts;
      while (i + sameDtCount < q.length) {
        const s = q[i + sameDtCount];
        if (
          s.x === prev.x &&
          s.y === prev.y &&
          s.z === prev.z &&
          s.health === prev.health &&
          s.armor === prev.armor &&
          s.ts - scanTs === targetDt
        ) {
          scanTs = s.ts;
          sameDtCount++;
        } else {
          break;
        }
      }

      if (sameDtCount >= 1) {
        w.writeU8(OP_REPEAT_SAME_DT);
        w.writeUVarint(sameDtCount);
        w.writeSVarint(targetDt);
        prev = q[i + sameDtCount - 1];
        prevDt = targetDt;
        i += sameDtCount;
        continue;
      }

      // Variable dt stationary run
      const dts: number[] = [];
      let lastTs = prev.ts;
      let j = i;
      while (j < q.length) {
        const s = q[j];
        if (
          s.x === prev.x &&
          s.y === prev.y &&
          s.z === prev.z &&
          s.health === prev.health &&
          s.armor === prev.armor
        ) {
          dts.push(s.ts - lastTs);
          lastTs = s.ts;
          j++;
        } else {
          break;
        }
      }
      w.writeU8(OP_REPEAT_VAR_DT);
      w.writeUVarint(dts.length);
      for (const dt of dts) {
        w.writeSVarint(dt);
      }
      prev = q[j - 1];
      prevDt = dts[dts.length - 1];
      i = j;
      continue;
    }

    const dt = cur.ts - prev.ts;
    w.writeU8(OP_DELTA);
    w.writeSVarint(dt);
    w.writeSVarint(cur.x - prev.x);
    w.writeSVarint(cur.y - prev.y);
    w.writeSVarint(cur.z - prev.z);
    w.writeSVarint(cur.health - prev.health);
    w.writeSVarint(cur.armor - prev.armor);

    prevDt = dt;
    prev = cur;
    i++;
  }

  const raw = w.toBuffer();
  if (hasNativeZstd()) {
    const compressed = zlibMaybeZstd.zstdCompressSync!(raw);
    return Buffer.concat([Buffer.from([COMPRESS_ZSTD]), compressed]);
  }
  const compressed = zlib.brotliCompressSync(raw, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
    },
  });
  return Buffer.concat([Buffer.from([COMPRESS_BROTLI]), compressed]);
}

export function decodeTrackChunk(blob: Buffer): TrackSample[] {
  if (blob.length < 2) {
    throw new Error('Track chunk blob too short');
  }
  const compression = blob[0];
  const payload = blob.subarray(1);
  let raw: Buffer;

  if (compression === COMPRESS_ZSTD) {
    if (!zlibMaybeZstd.zstdDecompressSync) {
      throw new Error('Track chunk compressed with zstd, which is not available in this Node runtime');
    }
    raw = zlibMaybeZstd.zstdDecompressSync(payload);
  } else if (compression === COMPRESS_BROTLI) {
    raw = zlib.brotliDecompressSync(payload);
  } else {
    throw new Error(`Unknown track chunk compression tag: ${compression}`);
  }

  const r = new ByteReader(raw);
  const version = r.readU8();
  if (version !== CODEC_VERSION) {
    throw new Error(`Unsupported track chunk version: ${version}`);
  }

  const count = r.readUVarint();
  if (count === 0) return [];

  let ts = r.readU64();
  let x = r.readSVarint();
  let y = r.readSVarint();
  let z = r.readSVarint();
  let health = r.readSVarint();
  let armor = r.readSVarint();

  const out: TrackSample[] = [
    {
      ts,
      x: x / POS_SCALE,
      y: y / POS_SCALE,
      z: z / POS_SCALE,
      health: health / STAT_SCALE,
      armor: armor / STAT_SCALE,
    },
  ];

  while (out.length < count) {
    const op = r.readU8();
    if (op === OP_DELTA) {
      ts += r.readSVarint();
      x += r.readSVarint();
      y += r.readSVarint();
      z += r.readSVarint();
      health += r.readSVarint();
      armor += r.readSVarint();
      out.push({
        ts,
        x: x / POS_SCALE,
        y: y / POS_SCALE,
        z: z / POS_SCALE,
        health: health / STAT_SCALE,
        armor: armor / STAT_SCALE,
      });
    } else if (op === OP_REPEAT_SAME_DT) {
      const repeatCount = r.readUVarint();
      const dt = r.readSVarint();
      for (let k = 0; k < repeatCount; k++) {
        ts += dt;
        out.push({
          ts,
          x: x / POS_SCALE,
          y: y / POS_SCALE,
          z: z / POS_SCALE,
          health: health / STAT_SCALE,
          armor: armor / STAT_SCALE,
        });
      }
    } else if (op === OP_REPEAT_VAR_DT) {
      const repeatCount = r.readUVarint();
      for (let k = 0; k < repeatCount; k++) {
        ts += r.readSVarint();
        out.push({
          ts,
          x: x / POS_SCALE,
          y: y / POS_SCALE,
          z: z / POS_SCALE,
          health: health / STAT_SCALE,
          armor: armor / STAT_SCALE,
        });
      }
    } else {
      throw new Error(`Unknown track chunk op: ${op}`);
    }
  }

  return out;
}
