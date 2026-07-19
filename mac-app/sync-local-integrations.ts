import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const _repo = path.resolve(import.meta.dirname, '..');
void _repo;

function replaceEnv(source: string, updates: Record<string, string>) {
  const pending = new Map(Object.entries(updates));
  const lines = source.split(/\r?\n/).filter(Boolean).map((line) => {
    const index = line.indexOf('=');
    if (index < 0) return line;
    const key = line.slice(0, index);
    if (!pending.has(key)) return line;
    const value = pending.get(key)!;
    pending.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of pending) lines.push(`${key}=${value}`);
  return `${lines.join('\n')}\n`;
}

async function main() {
  if (!process.env.OPENROUTER_API_KEY?.trim()) {
    throw new Error('OpenRouter key must be loaded from macOS Keychain into the trusted host process');
  }
  const stateDir = process.env.NEXUS_STATE_DIR ?? path.join(os.homedir(), '.nexus-data');
  const target = process.env.SKYVERN_ENV_FILE ?? path.join(stateDir, 'skyvern.env');
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const modelId = 'qwen/qwen3-vl-8b-instruct';
  const skyvernModel = 'OPENAI_COMPATIBLE';
  const next = replaceEnv(existing, {
    ENABLE_OPENAI_COMPATIBLE: 'true',
    OPENAI_COMPATIBLE_MODEL_KEY: skyvernModel,
    OPENAI_COMPATIBLE_MODEL_NAME: modelId,
    // These inert values are overridden with an ephemeral loopback bearer and
    // random port for each run. A reusable provider key is never written here.
    OPENAI_COMPATIBLE_API_KEY: 'NEXUS_HOST_GATEWAY_ONLY',
    OPENAI_COMPATIBLE_API_BASE: 'http://127.0.0.1:1/v1',
    OPENAI_COMPATIBLE_SUPPORTS_VISION: 'true',
    LLM_KEY: skyvernModel,
    SECONDARY_LLM_KEY: skyvernModel,
    ENABLE_OPENAI: 'false',
    ENABLE_ANTHROPIC: 'false',
    ENABLE_GEMINI: 'false',
    GEMINI_API_KEY: '',
    SKYVERN_TELEMETRY: 'false',
  });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, next, { mode: 0o600 });
  fs.chmodSync(target, 0o600);
  console.log(JSON.stringify({ success: true, skyvernModel, modelId, providerCredentialPersisted: false }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
