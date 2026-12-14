import { Cron } from 'croner';
import type { AppLogger } from '../logger';

/**
 * Resolve effective sampling cadence per plan:
 * actual rate = max(configured, server updaterate).
 */
export function resolveEffectiveCadenceMs(configuredMs: number, serverUpdateRateMs: number): number {
  const safeConfigured = Math.max(100, Math.round(configuredMs));
  const safeServer = Math.max(100, Math.round(serverUpdateRateMs));
  return Math.max(safeConfigured, safeServer);
}

interface LoopTask {
  name: string;
  intervalMs: number;
  running: boolean;
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  activePromise: Promise<void> | null;
  fn: (signal: AbortSignal) => Promise<void>;
}

export class IngestScheduler {
  private readonly loops = new Map<string, LoopTask>();
  private readonly crons = new Map<string, Cron>();
  private readonly abortController = new AbortController();
  private readonly logger?: AppLogger;
  private started = false;

  constructor(logger?: AppLogger) {
    this.logger = logger;
  }

  getSignal(): AbortSignal {
    return this.abortController.signal;
  }

  /**
   * Register a self-correcting periodic loop (does not overlap concurrent runs).
   */
  scheduleIntervalLoop(
    name: string,
    intervalMs: number,
    fn: (signal: AbortSignal) => Promise<void>,
    options?: { runImmediately?: boolean }
  ): void {
    this.cancelTask(name);
    const task: LoopTask = {
      name,
      intervalMs: Math.max(100, Math.round(intervalMs)),
      running: false,
      stopped: false,
      timer: null,
      activePromise: null,
      fn,
    };
    this.loops.set(name, task);

    if (this.started) {
      this.armLoop(task, options?.runImmediately ?? true);
    }
  }

  /**
   * Register a croner job (e.g., periodic maintenance or aligned schedules).
   */
  scheduleCron(name: string, pattern: string, fn: (signal: AbortSignal) => Promise<void>): void {
    this.cancelTask(name);
    const job = new Cron(
      pattern,
      { paused: !this.started, protect: true },
      async () => {
        if (this.abortController.signal.aborted) return;
        try {
          await fn(this.abortController.signal);
        } catch (err) {
          this.logger?.error({ task: name, err }, 'Scheduled cron task failed');
        }
      }
    );
    this.crons.set(name, job);
  }


  cancelTask(name: string): void {
    const loop = this.loops.get(name);
    if (loop) {
      loop.stopped = true;
      if (loop.timer) clearTimeout(loop.timer);
      this.loops.delete(name);
    }
    const cron = this.crons.get(name);
    if (cron) {
      cron.stop();
      this.crons.delete(name);
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const task of this.loops.values()) {
      this.armLoop(task, true);
    }
    for (const cron of this.crons.values()) {
      cron.resume();
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.abortController.abort(new Error('Scheduler stopped'));
    const inFlight: Array<Promise<void>> = [];
    for (const task of this.loops.values()) {
      task.stopped = true;
      if (task.timer) {
        clearTimeout(task.timer);
        task.timer = null;
      }
      if (task.activePromise) {
        inFlight.push(task.activePromise);
      }
    }
    for (const cron of this.crons.values()) {
      cron.stop();
    }
    if (inFlight.length > 0) {
      await Promise.race([
        Promise.allSettled(inFlight),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    }
  }

  listTasks(): Array<{ name: string; kind: 'loop' | 'cron'; intervalMs?: number }> {
    const result: Array<{ name: string; kind: 'loop' | 'cron'; intervalMs?: number }> = [];
    for (const task of this.loops.values()) {
      result.push({ name: task.name, kind: 'loop', intervalMs: task.intervalMs });
    }
    for (const name of this.crons.keys()) {
      result.push({ name, kind: 'cron' });
    }
    return result;
  }

  private armLoop(task: LoopTask, immediate: boolean): void {
    if (task.stopped || this.abortController.signal.aborted) return;

    const tick = async () => {
      if (task.stopped || this.abortController.signal.aborted) return;
      const startedAt = Date.now();
      task.running = true;
      const runPromise = (async () => {
        try {
          await task.fn(this.abortController.signal);
        } catch (err) {
          if (!this.abortController.signal.aborted) {
            this.logger?.error({ task: task.name, err }, 'Scheduled loop iteration failed');
          }
        } finally {
          task.running = false;
          task.activePromise = null;
        }
      })();
      task.activePromise = runPromise;
      await runPromise;

      if (!task.stopped && !this.abortController.signal.aborted) {
        const elapsed = Date.now() - startedAt;
        const delay = Math.max(50, task.intervalMs - elapsed);
        task.timer = setTimeout(() => {
          void tick();
        }, delay);
      }
    };

    if (immediate) {
      void tick();
    } else {
      task.timer = setTimeout(() => {
        void tick();
      }, task.intervalMs);
    }
  }
}
