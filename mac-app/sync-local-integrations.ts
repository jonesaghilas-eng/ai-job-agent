import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { decryptSecret } from '../lib/crypto';
import { selectSkyvernModel } from './openrouter-model-router';

const repo = path.resolve(import.meta.dirname, '..');
const runtimePath = path.join(repo, '.nexus-local', 'runtime.env');
dotenv.config({ path: runtimePath });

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

const logs: string[] = [];
const log = (msg: string) => {
  logs.push(msg);
  console.log(msg);
};

async function main() {
  const databaseUrl = process.env.LOCAL_DATABASE_URL ?? 'postgresql://nexus:nexus@127.0.0.1:54329/nexus';
  const email = (process.env.NEXUS_LOCAL_USER_EMAIL ?? 'local-user@example.com').toLowerCase();
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw new Error(`Local Nexus user not found: ${email}`);
    const openrouter = await prisma.apiKey.findFirst({
      where: { user_id: user.id, provider: 'openrouter', is_active: true },
      orderBy: { updated_at: 'desc' },
    });
    const gemini = await prisma.apiKey.findFirst({
      where: { user_id: user.id, provider: 'google', is_active: true },
      orderBy: { updated_at: 'desc' },
    });
    const alibaba = await prisma.apiKey.findFirst({
      where: { user_id: user.id, provider: 'alibaba', is_active: true },
      orderBy: { updated_at: 'desc' },
    });
    if (!openrouter && !gemini && !alibaba) throw new Error('No active OpenRouter, Google/Gemini or Alibaba/Qwen key is available for local Skyvern');

    const target = path.join(repo, 'skyvern-local', '.env');
    const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    let next: string;
    let skyvernModel: string;
    let sourceLabel: string;
    if (openrouter) {
      const apiKey = decryptSecret(openrouter.ciphertext);
      const model = await selectSkyvernModel(apiKey, {
        requireVision: true,
        minContext: 32_768,
        // Default balanced: do the job as well as possible, then pick the most
        // price-worthy model above the capability floor. Override via env vars.
        minIntelligence: Number(process.env.NEXUS_OPENROUTER_MIN_INTEL ?? '25'),
        maxUsdPer1MTokens: Number(process.env.NEXUS_OPENROUTER_MAX_PRICE ?? '0'),
        mode: (process.env.NEXUS_OPENROUTER_MODE ?? 'balanced') as 'economy' | 'balanced' | 'quality',
        log,
      });
      skyvernModel = 'OPENAI_COMPATIBLE';
      sourceLabel = openrouter.label ?? 'OpenRouter key';
      next = replaceEnv(existing, {
        ENABLE_OPENAI_COMPATIBLE: 'true',
        OPENAI_COMPATIBLE_MODEL_KEY: 'OPENAI_COMPATIBLE',
        OPENAI_COMPATIBLE_MODEL_NAME: model.id,
        OPENAI_COMPATIBLE_API_KEY: apiKey,
        OPENAI_COMPATIBLE_API_BASE: 'https://openrouter.ai/api/v1',
        OPENAI_COMPATIBLE_SUPPORTS_VISION: 'true',
        LLM_KEY: skyvernModel,
        SECONDARY_LLM_KEY: skyvernModel,
        ENABLE_GEMINI: gemini ? 'true' : 'false',
        GEMINI_API_KEY: gemini ? decryptSecret(gemini.ciphertext) : '',
      });
    } else if (gemini) {
      const apiKey = decryptSecret(gemini.ciphertext);
      skyvernModel = 'GEMINI_2.5_FLASH_LITE';
      sourceLabel = gemini.label ?? 'Google key';
      next = replaceEnv(existing, {
        ENABLE_OPENAI_COMPATIBLE: 'false',
        OPENAI_COMPATIBLE_MODEL_KEY: '',
        OPENAI_COMPATIBLE_MODEL_NAME: '',
        OPENAI_COMPATIBLE_API_KEY: '',
        OPENAI_COMPATIBLE_API_BASE: '',
        OPENAI_COMPATIBLE_SUPPORTS_VISION: 'false',
        LLM_KEY: skyvernModel,
        SECONDARY_LLM_KEY: skyvernModel,
        ENABLE_GEMINI: 'true',
        GEMINI_API_KEY: apiKey,
      });
    } else {
      const apiKey = decryptSecret(alibaba!.ciphertext);
      skyvernModel = 'OPENAI_COMPATIBLE';
      sourceLabel = alibaba!.label ?? 'Alibaba/Qwen key';
      next = replaceEnv(existing, {
        ENABLE_OPENAI_COMPATIBLE: 'true',
        OPENAI_COMPATIBLE_MODEL_KEY: 'OPENAI_COMPATIBLE',
        OPENAI_COMPATIBLE_MODEL_NAME: 'qwen/qwen3.7-plus',
        OPENAI_COMPATIBLE_API_KEY: apiKey,
        OPENAI_COMPATIBLE_API_BASE: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        OPENAI_COMPATIBLE_SUPPORTS_VISION: 'true',
        LLM_KEY: skyvernModel,
        SECONDARY_LLM_KEY: skyvernModel,
        ENABLE_GEMINI: 'false',
        GEMINI_API_KEY: '',
      });
    }
    fs.writeFileSync(target, next, { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    const modelId = openrouter
      ? (next.match(/^OPENAI_COMPATIBLE_MODEL_NAME=(.*)$/m)?.[1] ?? 'unknown')
      : skyvernModel;
    console.log(JSON.stringify({ success: true, skyvernModel, sourceLabel, modelId, logs }));
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
