import type { TimelineBucketItem } from '../types';

/**
 * Zoom-aware timeline summary loading. Summaries are requested in fixed, aligned chunks so that
 * panning and live refreshes reuse previously fetched data from a bounded client-side cache.
 */

export interface TimelineDataBounds {
  minMs: number | null;
  maxMs: number | null;
}

export interface TimelineSummary {
  items: TimelineBucketItem[];
  dataBounds: TimelineDataBounds | null;
}

const BUCKET_LADDER_MS = [
  1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
  1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000, 172_800_000,
  604_800_000,
];

const MIN_BUCKET_WIDTH_PX = 8;
const CHUNK_BUCKETS = 128;
const MAX_CHUNKS_PER_LOAD = 12;
const LIVE_EDGE_MS = 60_000;
const LIVE_EDGE_TTL_MS = 5_000;
const CACHE_CAPACITY = 256;

/**
 * Smallest bucket size from a fixed ladder that keeps each bucket at least a few pixels wide.
 */
export function pickBucketMs(spanMs: number, widthPx: number): number {
  const maxBuckets = Math.max(1, widthPx / MIN_BUCKET_WIDTH_PX);
  const target = spanMs / maxBuckets;
  return BUCKET_LADDER_MS.find((b) => b >= target) ?? BUCKET_LADDER_MS[BUCKET_LADDER_MS.length - 1];
}

export class LruCache<K, V> {
  private readonly entries = new Map<K, V>();

  constructor(private readonly capacity: number) {}

  get(key: K): V | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
  }
}

interface ChunkEntry {
  items: TimelineBucketItem[];
  dataBounds: TimelineDataBounds | null;
  fetchedAt: number;
  nearLiveEdge: boolean;
}

export class TimelineSummaryLoader {
  private readonly cache = new LruCache<string, ChunkEntry>(CACHE_CAPACITY);
  private readonly inflight = new Map<string, Promise<ChunkEntry>>();

  async load(fromMs: number, toMs: number, bucketMs: number): Promise<TimelineSummary> {
    const chunkMs = bucketMs * CHUNK_BUCKETS;
    const first = Math.floor(fromMs / chunkMs);
    const last = Math.min(Math.floor(toMs / chunkMs), first + MAX_CHUNKS_PER_LOAD - 1);

    const loads: Array<Promise<ChunkEntry>> = [];
    for (let idx = first; idx <= last; idx += 1) {
      loads.push(this.loadChunk(idx, bucketMs, chunkMs));
    }
    const chunks = await Promise.all(loads);

    const newest = chunks.reduce<ChunkEntry | null>(
      (best, c) => (best === null || c.fetchedAt > best.fetchedAt ? c : best),
      null
    );
    return {
      items: chunks.flatMap((c) => c.items),
      dataBounds: newest?.dataBounds ?? null,
    };
  }

  private loadChunk(idx: number, bucketMs: number, chunkMs: number): Promise<ChunkEntry> {
    const key = `${bucketMs}:${idx}`;
    const cached = this.cache.get(key);
    if (cached && (!cached.nearLiveEdge || Date.now() - cached.fetchedAt < LIVE_EDGE_TTL_MS)) {
      return Promise.resolve(cached);
    }

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const request = this.fetchChunk(idx * chunkMs, (idx + 1) * chunkMs, bucketMs)
      .then((entry) => {
        this.cache.set(key, entry);
        return entry;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, request);
    return request;
  }

  private async fetchChunk(fromMs: number, toMs: number, bucketMs: number): Promise<ChunkEntry> {
    const fetchedAt = Date.now();
    const res = await fetch(`/api/timeline?from=${fromMs}&to=${toMs}&bucketMs=${bucketMs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      items?: TimelineBucketItem[];
      dataBounds?: TimelineDataBounds;
    };
    return {
      items: body.items ?? [],
      dataBounds: body.dataBounds ?? null,
      fetchedAt,
      nearLiveEdge: toMs > fetchedAt - LIVE_EDGE_MS,
    };
  }
}
