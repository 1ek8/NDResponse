import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { REDACTED, REDACT_PATHS, scrubLogChunk } from './redact.js';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface CreateLoggerOptions {
  level?: LogLevel;
  destination?: DestinationStream;
  base?: Record<string, unknown>;
}

export function createScrubbingDestination(destination: DestinationStream): DestinationStream {
  return {
    write(chunk: string): void {
      destination.write(scrubLogChunk(chunk));
    },
  };
}

const defaultDestination: DestinationStream = {
  write(chunk: string): void {
    process.stdout.write(chunk);
  },
};

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const target = options.destination ?? defaultDestination;
  const pinoOptions: LoggerOptions = {
    level: options.level ?? 'info',
    base: { service: 'ndresponse', ...options.base },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: {
      paths: [...REDACT_PATHS],
      censor: REDACTED,
      remove: false,
    },
  };

  return pino(pinoOptions, createScrubbingDestination(target));
}
