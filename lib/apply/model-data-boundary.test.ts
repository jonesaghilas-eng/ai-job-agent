import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

function source(relativePath: string): string {
  return readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

test('Telegram answers and waitpoint HTTP answers share the local atomic service', () => {
  const telegram = source('lib/apply/telegram-answer.ts');
  const route = source('app/api/waitpoints/answer/route.ts');

  assert.match(telegram, /answerWaitpoint\(/);
  assert.doesNotMatch(telegram, /\brunObject\(|\brunText\(|resolveLlmForUser/);
  assert.match(route, /answerWaitpoint\(/);
  assert.doesNotMatch(route, /\bprisma\b|resolveWaitpoint|applyTask\.updateMany/);
});

test('external model entrypoints never construct prompts from raw CV text', () => {
  const aiTasks = source('lib/ai-tasks.ts');
  const autopilot = source('lib/autopilot/service.ts');
  const compiler = source('lib/profile-compiler.ts');
  const onboarding = source('lib/onboarding.ts');

  for (const entrypoint of [aiTasks, compiler, onboarding]) {
    assert.doesNotMatch(entrypoint, /`(?:CANDIDATE )?CV:\\n\$\{/);
    assert.doesNotMatch(entrypoint, /prompt:[^\n]*cv_text/i);
  }
  assert.doesNotMatch(aiTasks, /\binput\.cv\b|\bcvText\.slice\(/);
  assert.doesNotMatch(autopilot, /\bcv:\s*user\.cv_text\b/);
  assert.doesNotMatch(autopilot, /scoreJobsBatch\([\s\S]*?user\.cv_text/);
  assert.match(autopilot, /externalModelCandidateSnapshot/);
  assert.match(compiler, /externalModelCandidateSnapshot/);
  assert.match(onboarding, /externalModelCandidateSnapshot/);
});

test('there is no reusable public CV download capability', () => {
  assert.equal(existsSync(path.join(process.cwd(), 'app/api/cv-public/route.ts')), false);
  assert.doesNotMatch(source('proxy.ts'), /\/api\/cv-public/);
});
