import { logger } from './worker/src/modules/logger.js';

async function main() {
  process.env.NEXUS_STATE_DIR = '/tmp/log-test';
  const log = logger('form-filler');
  log.info({ message: 'test form-filler' });
  log.warn({ message: 'test warn' });
}

main().catch((e) => { console.error(e); process.exit(1); });
