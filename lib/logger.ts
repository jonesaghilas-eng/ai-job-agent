import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Minimal structured logger.
 *
 * Writes JSON lines to `.nexus-data/logs/app/app.log` (or `NEXUS_LOG_DIR` if set)
 * with a simple single-file rotation. If the log directory cannot be created or
 * written to, it falls back to `console` so logging never breaks the app.
 */

type LogInput = string | Record<string, unknown>;

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function getLogDir(): string | null {
  const env = process.env.NEXUS_LOG_DIR;
  if (env !== undefined && env === '') return null;
  return env ? env : path.join(os.homedir(), '.nexus-data', 'logs', 'app');
}

function serializeValue(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      message: value.message,
      name: value.name,
      stack: value.stack,
    };
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(serializeValue);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = serializeValue(v);
  }
  return out;
}

function safeStringify(obj: Record<string, unknown>): string {
  return JSON.stringify(serializeValue(obj));
}

function rotateIfNeeded(logDir: string): void {
  const logFile = path.join(logDir, 'app.log');
  try {
    const stats = fs.statSync(logFile);
    if (stats.size < MAX_LOG_BYTES) return;
    const rotated = path.join(logDir, 'app.log.1');
    try {
      fs.rmSync(rotated, { force: true });
    } catch {
      // ignore
    }
    fs.renameSync(logFile, rotated);
  } catch {
    // File may not exist yet; no rotation needed.
  }
}

function writeLog(level: string, input: LogInput, meta?: Record<string, unknown>): void {
  const entry: Record<string, unknown> = { level, timestamp: new Date().toISOString() };
  if (typeof input === 'string') {
    entry.message = input;
    if (meta) Object.assign(entry, meta);
  } else {
    Object.assign(entry, input);
  }

  const line = safeStringify(entry) + '\n';
  const logDir = getLogDir();

  if (logDir) {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      rotateIfNeeded(logDir);
      fs.appendFileSync(path.join(logDir, 'app.log'), line);
      return;
    } catch (e) {
      console.error('[logger] failed to write log file:', e);
    }
  }

  // Fallback to console if the file path is not configured or not writable.
  console.log(line.trimEnd());
}

export const logger = {
  info(input: LogInput, meta?: Record<string, unknown>): void {
    writeLog('info', input, meta);
  },
  warn(input: LogInput, meta?: Record<string, unknown>): void {
    writeLog('warn', input, meta);
  },
  error(input: LogInput, meta?: Record<string, unknown>): void {
    writeLog('error', input, meta);
  },
};
