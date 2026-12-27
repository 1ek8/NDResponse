import type { DestinationStream, Logger } from 'pino';
import { createLogger, type LogLevel } from '../../src/lib/logger.js';

export interface MemoryLogs {
  stream: DestinationStream;
  lines: () => Record<string, unknown>[];
  text: () => string;
  clear: () => void;
}

export function createMemoryDestination(): MemoryLogs {
  const chunks: string[] = [];
  const stream: DestinationStream = {
    write(chunk: string): void {
      chunks.push(chunk);
    },
  };

  return {
    stream,
    lines() {
      return chunks
        .join('')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    text() {
      return chunks.join('');
    },
    clear() {
      chunks.length = 0;
    },
  };
}

export function createTestLogger(level: LogLevel = 'debug'): { logger: Logger; memory: MemoryLogs } {
  const memory = createMemoryDestination();
  const logger = createLogger({ level, destination: memory.stream });
  return { logger, memory };
}
