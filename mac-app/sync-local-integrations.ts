import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { decryptSecret } from '../lib/crypto';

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

async function main() {
  const databaseUrl = process.env.LOCAL_DATABASE_URL ?? 'postgresql://nexus:nexus@127.0.0.1:54329/nexus';
  const email = (process.env.NEXUS_LOCAL_USER_EMAIL ?? 'jones.aghilas@gmail.com').toLowerCase();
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
    const runtimeOpenRouter = process.env.OPENROUTER_API_KEY?.trim();
    if (!openrouter && !runtimeOpenRouter && !gemini) {
      throw new Error('No active OpenRouter or Google/Gemini key is available for local Skyvern');
    }

    const target = path.join(repo, 'skyvern-local', '.env');
    const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    let next: string;
    let skyvernModel: string;
    let sourceLabel: string;
    if (openrouter || runtimeOpenRouter) {
      const apiKey = openrouter ? decryptSecret(openrouter.ciphertext) : runtimeOpenRouter!;
      skyvernModel = 'OPENAI_COMPATIBLE';
      sourceLabel = openrouter?.label ?? 'OpenRouter runtime key';
      next = replaceEnv(existing, {
        ENABLE_OPENAI_COMPATIBLE: 'true',
        OPENAI_COMPATIBLE_MODEL_KEY: 'OPENAI_COMPATIBLE',
        // qwen3.7-max has NO vision endpoint on OpenRouter ("No endpoints found
        // that support image input") and Skyvern always sends screenshots.
        // qwen3-vl-8b-instruct is the dedicated vision-language tier — ~4x
        // cheaper than qwen3.7-plus and purpose-built for UI grounding; verified
        // live (completed a real Skyvern run in 1 step).
        OPENAI_COMPATIBLE_MODEL_NAME: 'qwen/qwen3-vl-8b-instruct',
        OPENAI_COMPATIBLE_API_KEY: apiKey,
        OPENAI_COMPATIBLE_API_BASE: 'https://openrouter.ai/api/v1',
        OPENAI_COMPATIBLE_SUPPORTS_VISION: 'true',
        LLM_KEY: skyvernModel,
        SECONDARY_LLM_KEY: skyvernModel,
        ENABLE_GEMINI: gemini ? 'true' : 'false',
        GEMINI_API_KEY: gemini ? decryptSecret(gemini.ciphertext) : '',
      });
    } else {
      const apiKey = decryptSecret(gemini!.ciphertext);
      skyvernModel = 'GEMINI_2.5_FLASH_LITE';
      sourceLabel = gemini!.label ?? 'Google key';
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
    }
    fs.writeFileSync(target, next, { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    console.log(JSON.stringify({ success: true, skyvernModel, sourceLabel }));
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
