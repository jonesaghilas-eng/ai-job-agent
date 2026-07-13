import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { logger } from './logger.js';

describe('logger', () => {
  let logDir: string;

  beforeEach(() => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-logger-test-'));
    process.env.WORKER_LOG_DIR = logDir;
    process.env.WORKER_LOG_STDOUT = 'false';
    process.env.WORKER_LOG_MAX_BYTES = '120';
    process.env.WORKER_LOG_LEVEL = 'debug';
  });

  afterEach(() => {
    try { fs.rmSync(logDir, { recursive: true, force: true }); } catch { /* ignore */ }
    delete process.env.WORKER_LOG_DIR;
    delete process.env.WORKER_LOG_MAX_BYTES;
    process.env.WORKER_LOG_STDOUT = 'true';
    process.env.WORKER_LOG_LEVEL = 'info';
  });

  function readLogLines(): Array<Record<string, unknown>> {
    const lines: Array<Record<string, unknown>> = [];
    if (!fs.existsSync(logDir)) return lines;
    const files = fs.readdirSync(logDir).filter((f) => f.endsWith('.log'));
    for (const file of files) {
      const content = fs.readFileSync(path.join(logDir, file), 'utf8');
      for (const line of content.split('\n')) {
        if (line.trim().length === 0) continue;
        lines.push(JSON.parse(line));
      }
    }
    return lines;
  }

  it('writes JSON log lines with the expected fields', () => {
    const log = logger('test');
    log.info({ message: 'hello world', jobKey: 'job-1', metadata: { step: 1 } });

    const lines = readLogLines();
    assert.strictEqual(lines.length, 1);
    const entry = lines[0];
    assert.strictEqual(entry.level, 'info');
    assert.strictEqual(entry.context, 'test');
    assert.strictEqual(entry.message, 'hello world');
    assert.strictEqual(entry.jobKey, 'job-1');
    assert.strictEqual(typeof entry.timestamp, 'string');
    assert.deepStrictEqual(entry.metadata, { step: 1 });
    assert(!('error' in entry));
  });

  it('serializes errors and unknown error values', () => {
    const log = logger('test');
    log.error({ message: 'failed', jobKey: 'job-2', error: new Error('boom') });
    log.error({ message: 'raw', error: { code: 42 } });

    const lines = readLogLines();
    assert.strictEqual(lines.length, 2);
    assert.strictEqual(lines[0].error, 'boom');
    assert.strictEqual(lines[1].error, '{"code":42}');
  });

  it('filters by WORKER_LOG_LEVEL', () => {
    process.env.WORKER_LOG_LEVEL = 'warn';
    const log = logger('level-test');
    log.debug('should not appear');
    log.info('should not appear');
    log.warn('should appear');
    log.error('should also appear');

    const lines = readLogLines().filter((l) => l.context === 'level-test');
    assert.strictEqual(lines.length, 2);
    assert.strictEqual(lines[0].level, 'warn');
    assert.strictEqual(lines[1].level, 'error');

    process.env.WORKER_LOG_LEVEL = 'debug';
  });

  it('rotates files when the active log exceeds the max size', () => {
    const log = logger('rotate-test');
    // Max file bytes is 120; each JSON line is ~80 bytes, so 3 writes should rotate.
    log.info('first line for rotation');
    log.info('second line for rotation');
    log.info('third line for rotation');

    const files = fs.readdirSync(logDir).filter((f) => f.endsWith('.log')).sort();
    assert(files.includes('worker.log'));
    assert(files.includes('worker-1.log'));

    const rotateLines = readLogLines().filter((l) => l.context === 'rotate-test');
    assert.strictEqual(rotateLines.length, 3);
    assert.strictEqual(rotateLines[0].message, 'first line for rotation');
    assert.strictEqual(rotateLines[2].message, 'third line for rotation');
  });

  it('keeps a maximum of 10 numbered rotation files', () => {
    const log = logger('rotate-max');
    for (let i = 0; i < 25; i++) {
      log.info(`line ${i} for max files`);
    }

    const files = fs.readdirSync(logDir).filter((f) => f.endsWith('.log')).sort();
    const workerFiles = files.filter((f) => /^worker(-\d+)?\.log$/.test(f));
    assert.strictEqual(workerFiles.length, 10, `expected 10 files, got ${workerFiles.length}`);
  });
});
