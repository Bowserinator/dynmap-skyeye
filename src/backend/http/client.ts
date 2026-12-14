
const HTTP_NOT_MODIFIED = 304;
export type SampleKind =
  | 'world'
  | 'markers'
  | 'players'
  | 'tile_head'
  | 'tile_get'
  | 'config'
  | 'face'
  | 'icon';

export type SampleStatus = 'ok' | 'unchanged' | 'failed';

export interface SampleLogEntry {
  kind: SampleKind;
  world: string | null;
  startedAt: number;
  durationMs: number;
  status: SampleStatus;
  httpStatus: number | null;
  error: string | null;
  bytes: number;
}

export type SampleLogSink = (entry: SampleLogEntry) => void;

export interface BackoffConfig {
  initial: number;
  max: number;
  factor: number;
  jitter: number;
}

export interface HttpClientConfig {
  userAgent: string;
  maxConcurrentRequests: number;
  minRequestIntervalMs: number;
  timeoutMs: number;
  backoff: BackoffConfig;
  maxRetries?: number;
}

export interface HttpRequestOptions {
  kind: SampleKind;
  world?: string | null;
  method?: 'GET' | 'HEAD';
  etag?: string | null;
  lastModified?: string | null;
  headers?: Record<string, string>;
  retries?: number;
  signal?: AbortSignal;
}

export interface HttpResponseData {
  status: 'ok' | 'unchanged';
  httpStatus: number;
  headers: Record<string, string>;
  etag: string | null;
  lastModified: string | null;
  body: Buffer;
}

export interface BackoffState {
  consecutiveFailures: number;
  nextAllowedAt: number;
  lastError: string | null;
  lastFailureAt: number | null;
}

export class HttpRequestError extends Error {
  readonly httpStatus: number | null;
  readonly retryable: boolean;

  constructor(message: string, httpStatus: number | null, retryable: boolean) {
    super(message);
    this.name = 'HttpRequestError';
    this.httpStatus = httpStatus;
    this.retryable = retryable;
  }
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function computeBackoffDelay(
  attempt: number,
  config: BackoffConfig,
  random: () => number = Math.random
): number {
  const exp = config.initial * Math.pow(config.factor, Math.max(0, attempt));
  const capped = Math.min(config.max, exp);
  if (config.jitter <= 0) return Math.round(capped);
  const spread = capped * config.jitter;
  const offset = (random() * 2 - 1) * spread;
  return Math.max(0, Math.round(capped + offset));
}

export class RateLimitedHttpClient {
  private readonly config: HttpClientConfig;
  private readonly sink?: SampleLogSink;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly random: () => number;

  private activeCount = 0;
  private readonly waitQueue: Array<() => void> = [];
  private lastRequestStart = 0;
  private pacingChain: Promise<void> = Promise.resolve();

  private backoffState: BackoffState = {
    consecutiveFailures: 0,
    nextAllowedAt: 0,
    lastError: null,
    lastFailureAt: null,
  };

  constructor(
    config: HttpClientConfig,
    deps?: {
      sink?: SampleLogSink;
      fetchImpl?: FetchLike;
      now?: () => number;
      random?: () => number;
    }
  ) {
    this.config = config;
    this.sink = deps?.sink;
    this.fetchImpl = deps?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = deps?.now ?? Date.now;
    this.random = deps?.random ?? Math.random;
  }

  getBackoffState(): BackoffState {
    return { ...this.backoffState };
  }

  resetBackoff(): void {
    this.backoffState = {
      consecutiveFailures: 0,
      nextAllowedAt: 0,
      lastError: null,
      lastFailureAt: null,
    };
  }

  async get(url: string, options: Omit<HttpRequestOptions, 'method'>): Promise<HttpResponseData> {
    return this.request(url, { ...options, method: 'GET' });
  }

  async head(url: string, options: Omit<HttpRequestOptions, 'method'>): Promise<HttpResponseData> {
    return this.request(url, { ...options, method: 'HEAD' });
  }

  async getJson<T = unknown>(url: string, options: Omit<HttpRequestOptions, 'method'>): Promise<T> {
    const res = await this.get(url, options);
    return JSON.parse(res.body.toString('utf8')) as T;
  }

  async request(url: string, options: HttpRequestOptions): Promise<HttpResponseData> {
    const maxRetries = options.retries ?? this.config.maxRetries ?? 2;
    let attempt = 0;

    while (true) {
      const waitBackoff = this.backoffState.nextAllowedAt - this.now();
      if (waitBackoff > 0) {
        await sleep(waitBackoff, options.signal);
      }

      try {
        const result = await this.executeOnce(url, options);
        this.resetBackoff();
        return result;
      } catch (err) {
        const isRetryable = err instanceof HttpRequestError ? err.retryable : true;
        const message = err instanceof Error ? err.message : String(err);

        this.backoffState.consecutiveFailures += 1;
        this.backoffState.lastError = message;
        this.backoffState.lastFailureAt = this.now();

        if (!isRetryable || attempt >= maxRetries || options.signal?.aborted) {
          const delay = computeBackoffDelay(
            this.backoffState.consecutiveFailures - 1,
            this.config.backoff,
            this.random
          );
          this.backoffState.nextAllowedAt = this.now() + delay;
          throw err;
        }

        const retryDelay = computeBackoffDelay(attempt, this.config.backoff, this.random);
        this.backoffState.nextAllowedAt = this.now() + retryDelay;
        attempt += 1;
        await sleep(retryDelay, options.signal);
      }
    }
  }

  private async executeOnce(url: string, options: HttpRequestOptions): Promise<HttpResponseData> {
    await this.acquireSlot();
    const startedAt = this.now();
    try {
      await this.paceRequest(options.signal);

      const headers: Record<string, string> = {
        'User-Agent': this.config.userAgent,
        ...options.headers,
      };
      if (options.etag) {
        headers['If-None-Match'] = options.etag;
      }
      if (options.lastModified) {
        headers['If-Modified-Since'] = options.lastModified;
      }

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(new Error('Request timeout')), this.config.timeoutMs);

      const onExternalAbort = () => controller.abort(options.signal?.reason ?? new Error('Aborted'));
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: options.method ?? 'GET',
          headers,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutHandle);
        options.signal?.removeEventListener('abort', onExternalAbort);
      }

      const headerMap: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headerMap[key.toLowerCase()] = value;
      });
      const etag = headerMap['etag'] ?? null;
      const lastModified = headerMap['last-modified'] ?? null;

      if (response.status === HTTP_NOT_MODIFIED) {
        const durationMs = Math.max(0, this.now() - startedAt);
        this.emitLog({
          kind: options.kind,
          world: options.world ?? null,
          startedAt,
          durationMs,
          status: 'unchanged',
          httpStatus: HTTP_NOT_MODIFIED,
          error: null,
          bytes: 0,
        });
        return {
          status: 'unchanged',
          httpStatus: HTTP_NOT_MODIFIED,
          headers: headerMap,
          etag,
          lastModified,
          body: Buffer.alloc(0),
        };
      }

      const body =
        options.method === 'HEAD'
          ? Buffer.alloc(0)
          : Buffer.from(await response.arrayBuffer());

      if (!response.ok) {
        const retryable = response.status >= 500 || response.status === 429 || response.status === 408;
        const durationMs = Math.max(0, this.now() - startedAt);
        const errorMsg = `HTTP ${response.status} ${response.statusText}`.trim();
        this.emitLog({
          kind: options.kind,
          world: options.world ?? null,
          startedAt,
          durationMs,
          status: 'failed',
          httpStatus: response.status,
          error: errorMsg,
          bytes: body.length,
        });
        throw new HttpRequestError(errorMsg, response.status, retryable);
      }

      const durationMs = Math.max(0, this.now() - startedAt);
      this.emitLog({
        kind: options.kind,
        world: options.world ?? null,
        startedAt,
        durationMs,
        status: 'ok',
        httpStatus: response.status,
        error: null,
        bytes: body.length,
      });

      return {
        status: 'ok',
        httpStatus: response.status,
        headers: headerMap,
        etag,
        lastModified,
        body,
      };
    } catch (err) {
      if (!(err instanceof HttpRequestError)) {
        const durationMs = Math.max(0, this.now() - startedAt);
        const message = err instanceof Error ? err.message : String(err);
        this.emitLog({
          kind: options.kind,
          world: options.world ?? null,
          startedAt,
          durationMs,
          status: 'failed',
          httpStatus: null,
          error: message,
          bytes: 0,
        });
        throw new HttpRequestError(message, null, true);
      }
      throw err;
    } finally {
      this.releaseSlot();
    }
  }

  private emitLog(entry: SampleLogEntry): void {
    try {
      this.sink?.(entry);
    } catch {
      // Sink errors must not break HTTP transport
    }
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeCount < this.config.maxConcurrentRequests) {
      this.activeCount += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.activeCount += 1;
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  private async paceRequest(signal?: AbortSignal): Promise<void> {
    const interval = this.config.minRequestIntervalMs;
    if (interval <= 0) return;

    const prev = this.pacingChain;
    let release!: () => void;
    this.pacingChain = new Promise<void>((res) => {
      release = res;
    });

    await prev;
    try {
      const elapsed = this.now() - this.lastRequestStart;
      if (this.lastRequestStart > 0 && elapsed < interval) {
        await sleep(interval - elapsed, signal);
      }
      this.lastRequestStart = this.now();
    } finally {
      release();
    }
  }
}
