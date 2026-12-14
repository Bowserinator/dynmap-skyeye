import pino, { type Logger } from 'pino';
import pinoPretty from 'pino-pretty';

export type AppLogger = Logger;

export function createLogger(options?: {
  name?: string;
  level?: string;
  silent?: boolean;
}): AppLogger {
  const level = options?.silent ? 'silent' : (options?.level ?? process.env.LOG_LEVEL ?? 'info');
  const name = options?.name ?? 'skyeye';

  if (process.env.LOG_FORMAT === 'json') {
    return pino({
      name,
      level,
      timestamp: pino.stdTimeFunctions.isoTime,
    });
  }

  const prettyStream = pinoPretty({
    colorize: !process.env.NO_COLOR,
    translateTime: 'SYS:HH:MM:ss.l',
    ignore: 'pid,hostname,name',
    singleLine: true,
  });

  return pino(
    {
      name,
      level,
    },
    prettyStream
  );
}

export type ShutdownHandler = () => Promise<void> | void;

export class ShutdownManager {
  private readonly handlers: Array<{ name: string; fn: ShutdownHandler }> = [];
  private shuttingDown = false;
  private readonly logger?: AppLogger;

  constructor(logger?: AppLogger) {
    this.logger = logger;
  }

  register(name: string, fn: ShutdownHandler): () => void {
    const entry = { name, fn };
    this.handlers.push(entry);
    return () => {
      const idx = this.handlers.indexOf(entry);
      if (idx >= 0) this.handlers.splice(idx, 1);
    };
  }


  async shutdown(signal = 'manual'): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.logger?.info({ signal }, 'Starting graceful shutdown');

    for (let i = this.handlers.length - 1; i >= 0; i--) {
      const { name, fn } = this.handlers[i];
      try {
        await fn();
        this.logger?.debug({ handler: name }, 'Shutdown handler completed');
      } catch (err) {
        this.logger?.error({ handler: name, err }, 'Shutdown handler failed');
      }
    }

    this.logger?.info({ signal }, 'Graceful shutdown complete');
  }

  attachProcessSignals(onComplete?: (code: number) => void): () => void {
    const onSigInt = () => {
      void this.shutdown('SIGINT').then(() => onComplete?.(0));
    };
    const onSigTerm = () => {
      void this.shutdown('SIGTERM').then(() => onComplete?.(0));
    };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    return () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };
  }
}
