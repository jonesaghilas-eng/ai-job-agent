import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTelegramContext } from './telegram-context';

const root = process.cwd();

test('Telegram v1 has no external voice transcription or free-form model route', () => {
  const transcription = fs.readFileSync(path.join(root, 'lib/transcribe.ts'), 'utf8');
  const agent = fs.readFileSync(path.join(root, 'lib/telegram-agent.ts'), 'utf8');
  assert.doesNotMatch(transcription, /api\.openai\.com|generativelanguage|openrouter\.ai/);
  assert.doesNotMatch(agent, /generateText|resolveModel|reserveBudget|openrouter/i);
});

test('raw Telegram history is never rendered into an external prompt', () => {
  assert.equal(formatTelegramContext([{
    role: 'user',
    text: 'sentinel-password 19900101-1234',
    at: new Date().toISOString(),
  }]), '');
});

test('worker autonomy endpoint is shutdown-only', () => {
  const route = fs.readFileSync(path.join(root, 'app/api/worker/set-autopilot/route.ts'), 'utf8');
  assert.match(route, /CONSENT_REQUIRED_IN_DESKTOP_UI/);
  assert.doesNotMatch(route, /autonomy_enabled\s*=\s*true/);
  assert.doesNotMatch(route, /auto_submit\s*=\s*body\.autoSubmit/);
});
