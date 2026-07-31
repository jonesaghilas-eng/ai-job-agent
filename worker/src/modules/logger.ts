/**
 * Structured logger for the Nexus apply worker.
 *
 * Writes JSON log lines to rotating files in the installation state directory.
 * and optionally mirrors to stdout. Uses only built-in `node:fs` and the
 * Node.js `process.stdout` stream (a `node:stream` Writable); no third-party
 * logging dependencies like `winston` or `pino`.
 */
import fs from 'node:fs';
import path from 'node:path';

// ── Configuration ──────────────────────────────────────────────────────────

const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_FILES = 10; // worker.log + worker-1.log ... worker-9.log

function getLogDir(): string {
  const stateDir = process.env.NEXUS_STATE_DIR ?? path.resolve(process.cwd(), '..', '.nexus-data');
  return path.resolve(process.env.WORKER_LOG_DIR ?? path.join(stateDir, 'logs', 'worker'));
}

function getMaxFileBytes(): number {
  const env = process.env.WORKER_LOG_MAX_BYTES;
  const parsed = env ? Number(env) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_FILE_BYTES;
}

function stdoutEnabled(): boolean {
  return process.env.WORKER_LOG_STDOUT !== 'false';
}

function getMinLevel(): number {
  return LEVEL_RANK[process.env.WORKER_LOG_LEVEL?.toLowerCase() ?? 'info'] ?? 1;
}

const LEVEL_RANK: Record<string, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

// ── Types ──────────────────────────────────────────────────────────────────

interface LogEntry {
  message: string;
  jobKey?: string;
  error?: unknown;
  metadata?: Record<string, unknown>;
}

interface Logger {
  debug(input: string | Partial<LogEntry>): void;
  info(input: string | Partial<LogEntry>): void;
  warn(input: string | Partial<LogEntry>): void;
  error(input: string | Partial<LogEntry>): void;
}

// ── Safe JSON serialization ────────────────────────────────────────────────

function safeStringify(value: unknown): string {
  const seen = new Set<unknown>();
  try {
    return JSON.stringify(value, (key, val) => {
      if (val instanceof Error) {
        return { name: val.name, message: val.message, stack: val.stack };
      }
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    });
  } catch {
    return JSON.stringify({ value: String(value) });
  }
}

function errorString(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return safeStringify(error);
  } catch {
    return String(error);
  }
}

// ── File rotation state ────────────────────────────────────────────────────

let fd: number | null = null;
let currentPath: string | null = null;
let rotating = false;
const buffer: string[] = [];

function logPath(): string {
  return path.join(getLogDir(), 'worker.log');
}

function ensureLogDir(): void {
  try {
    fs.mkdirSync(getLogDir(), { recursive: true });
  } catch {
    // best-effort
  }
}

function rotateLogFiles(): void {
  const dir = getLogDir();
  ensureLogDir();
  // Shift worker-N.log -> worker-(N+1).log, then worker.log -> worker-1.log.
  for (let i = MAX_FILES - 2; i >= 1; i--) {
    const src = path.join(dir, `worker-${i}.log`);
    const dst = path.join(dir, `worker-${i + 1}.log`);
    if (fs.existsSync(src)) {
      try {
        fs.renameSync(src, dst);
      } catch {
        // ignore races
      }
    }
  }
  const active = logPath();
  if (fs.existsSync(active)) {
    try {
      fs.renameSync(active, path.join(dir, 'worker-1.log'));
    } catch {
      // ignore races
    }
  }
}

function closeFd(): void {
  if (fd !== null) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    fd = null;
    currentPath = null;
  }
}

function openFd(): void {
  if (fd !== null) return;
  ensureLogDir();
  currentPath = logPath();
  try {
    fd = fs.openSync(currentPath, 'a');
  } catch (err) {
    // Avoid recursion: write to stderr only if stdout logging is off.
    if (!stdoutEnabled()) {
      process.stderr.write(`logger open failed: ${err instanceof Error ? err.message : err}\n`);
    }
    fd = null;
    currentPath = null;
  }
}

function needsRotation(): boolean {
  if (fd === null || currentPath === null) return false;
  try {
    const stats = fs.fstatSync(fd);
    return stats.size >= getMaxFileBytes();
  } catch {
    return false;
  }
}

function ensureCurrentPath(): void {
  if (fd !== null && currentPath !== logPath()) {
    closeFd();
  }
  openFd();
}

function writeToFile(line: string): void {
  ensureCurrentPath();
  if (fd === null) {
    buffer.push(line);
    return;
  }
  try {
    fs.writeSync(fd, line);
  } catch (err) {
    if (!stdoutEnabled()) {
      process.stderr.write(`logger write failed: ${err instanceof Error ? err.message : err}\n`);
    }
    closeFd();
  }
}

function rotateAndReopen(): void {
  if (rotating) return;
  rotating = true;
  closeFd();
  try {
    rotateLogFiles();
  } catch {
    // ignore
  }
  rotating = false;
  openFd();
  // Flush any messages that queued while the fd was closed.
  while (buffer.length > 0) {
    const line = buffer.shift();
    if (line) writeToFile(line);
  }
}

function writeLine(line: string): void {
  if (stdoutEnabled()) {
    try {
      process.stdout.write(line);
    } catch {
      // stdout may be closed during process exit; ignore.
    }
  }

  if (rotating) {
    buffer.push(line);
    return;
  }

  ensureCurrentPath();

  if (needsRotation()) {
    rotateAndReopen();
  }

  writeToFile(line);
}

// ── Public logging API ─────────────────────────────────────────────────────

function log(context: string, level: LogLevel, input: string | Partial<LogEntry>): void {
  const levelRank = LEVEL_RANK[level];
  if (levelRank < getMinLevel()) return;

  const entry: Partial<LogEntry> = typeof input === 'string' ? { message: input } : input;
  const payload: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    context,
  };

  if (entry.message) payload.message = entry.message;
  if (entry.jobKey) payload.jobKey = entry.jobKey;
  if (entry.error !== undefined) payload.error = errorString(entry.error);
  if (entry.metadata && Object.keys(entry.metadata).length > 0) {
    payload.metadata = entry.metadata;
  }

  const line = safeStringify(payload) + '\n';
  writeLine(line);
}

/** Create a contextual logger bound to a module name. */
export function logger(context: string): Logger {
  return {
    debug: (input) => log(context, 'debug', input),
    info: (input) => log(context, 'info', input),
    warn: (input) => log(context, 'warn', input),
    error: (input) => log(context, 'error', input),
  };
}

/** Default logger for the worker itself. */
export default logger('worker');
