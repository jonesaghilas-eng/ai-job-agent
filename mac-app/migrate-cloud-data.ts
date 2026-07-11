import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { decryptSecret, encryptSecret } from '../lib/crypto';

const repo = path.resolve(import.meta.dirname, '..');
const stateDir = path.join(repo, '.nexus-local');
const sourceEnvPath = process.argv.includes('--source-env')
  ? process.argv[process.argv.indexOf('--source-env') + 1]
  : path.join(stateDir, 'vercel-production.env');
const apply = process.argv.includes('--apply');
const ownerEmail = (process.env.NEXUS_LOCAL_USER_EMAIL ?? 'jonesaghilas@gmail.com').toLowerCase();
const ownerName = process.env.NEXUS_LOCAL_USER_NAME ?? 'Jones Dabbab';
// Gmail dot aliases belong to one mailbox and are safe to merge. A different
// address is a different tenant and is imported only when explicitly requested.
const allowedEmails = (process.env.NEXUS_MIGRATION_EMAILS ?? 'jonesaghilas@gmail.com,jones.aghilas@gmail.com')
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);
const localUrl = process.env.LOCAL_DATABASE_URL ?? 'postgresql://nexus:nexus@127.0.0.1:54329/nexus';

function readEnv(file: string) {
  if (!fs.existsSync(file)) return {};
  return dotenv.parse(fs.readFileSync(file));
}

function usable(value: string | undefined) {
  return Boolean(value?.trim() && value.trim() !== '""');
}

function comparableEmail(email: string | null | undefined) {
  const normalized = email?.trim().toLowerCase() ?? '';
  const [localPart, domain] = normalized.split('@');
  return domain === 'gmail.com' ? `${localPart.replaceAll('.', '')}@${domain}` : normalized;
}

function client(url: string) {
  const pool = new Pool({ connectionString: url, max: 2 });
  return new PrismaClient({ adapter: new PrismaPg(pool) });
}

function remapJobKey(jobIdMap: Map<string, string>, jobKey: string) {
  return jobIdMap.get(jobKey) ?? jobKey;
}

function requiredJson(value: Prisma.JsonValue): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  return value === null ? Prisma.JsonNull : value as Prisma.InputJsonValue;
}

function nullableJson(value: Prisma.JsonValue | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return value === null ? Prisma.DbNull : value as Prisma.InputJsonValue;
}

function reportFile() {
  return path.join(stateDir, 'migration-report.json');
}

function reencryptSecret(ciphertext: string | null, sourceKey: string, targetKey: string) {
  if (!ciphertext) return null;
  const previous = process.env.APP_ENCRYPTION_KEY;
  process.env.APP_ENCRYPTION_KEY = sourceKey;
  const plaintext = decryptSecret(ciphertext);
  process.env.APP_ENCRYPTION_KEY = targetKey;
  const result = encryptSecret(plaintext);
  if (previous) process.env.APP_ENCRYPTION_KEY = previous;
  else delete process.env.APP_ENCRYPTION_KEY;
  return result;
}

async function main() {
  const sourceEnv = readEnv(sourceEnvPath);
  const sourceUrl = process.env.SOURCE_DATABASE_URL ?? sourceEnv.DATABASE_URL;
  if (!usable(sourceUrl)) {
    throw new Error(
      `SOURCE_DATABASE_URL is missing. Add the Supabase direct connection string to ${sourceEnvPath} or export SOURCE_DATABASE_URL before running this command.`,
    );
  }

  const source = client(sourceUrl!);
  const target = client(localUrl);
  try {
    const users = await source.user.findMany({
      where: { email: { in: allowedEmails } },
      orderBy: { updated_at: 'asc' },
    });
    if (!users.length) throw new Error(`No source users matched: ${allowedEmails.join(', ')}`);

    const sourceUserIds = users.map((user) => user.id);
    const [runs, jobs, applications, logs, events, waitpoints, intents, applyRuns, applyTasks, profileNodes, costs, deadLetters, sourceRuns, apiKeys] = await Promise.all([
      source.agentRun.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.job.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.application.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.aiLog.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.jobEvent.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.waitpoint.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.submissionIntent.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.applyRun.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.applyTask.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.profileNode.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.runCost.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.deadLetter.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.sourceRun.findMany({ where: { user_id: { in: sourceUserIds } } }),
      source.apiKey.findMany({ where: { user_id: { in: sourceUserIds } } }),
    ]);

    // A user can have met the same listing through both historical accounts.
    // Preserve the newest job and remap every dependent row to that canonical id.
    const canonicalJobs = new Map<string, typeof jobs[number]>();
    const jobIdMap = new Map<string, string>();
    for (const job of [...jobs].sort((a, b) => a.updated_at.getTime() - b.updated_at.getTime())) {
      const prior = canonicalJobs.get(job.url);
      const selected = !prior || job.updated_at >= prior.updated_at ? job : prior;
      canonicalJobs.set(job.url, selected);
    }
    for (const job of jobs) jobIdMap.set(job.id, canonicalJobs.get(job.url)!.id);

    const primary = users.find((user) => comparableEmail(user.email) === comparableEmail(ownerEmail)) ?? users.at(-1)!;
    const fallback = [...users].reverse().find((user) => user.cv_text || user.preferences_json) ?? primary;
    const sourceEncryptionKey = process.env.SOURCE_APP_ENCRYPTION_KEY ?? sourceEnv.APP_ENCRYPTION_KEY;
    const localEncryptionKey = process.env.APP_ENCRYPTION_KEY;
    const encryptedCredentialsAvailable = usable(sourceEncryptionKey);
    const gmailConnected = users.some((user) => Boolean(user.gmail_refresh_token));
    const gmailRuntimeReady = usable(sourceEnv.GOOGLE_CLIENT_ID) && usable(sourceEnv.GOOGLE_CLIENT_SECRET);
    if (apply && (apiKeys.length || gmailConnected) && !encryptedCredentialsAvailable) {
      throw new Error('Complete import requires APP_ENCRYPTION_KEY from the deployed Nexus environment to restore encrypted API keys, browser sessions, and Gmail tokens.');
    }
    if (apply && (apiKeys.length || gmailConnected) && !usable(localEncryptionKey)) {
      throw new Error('APP_ENCRYPTION_KEY is missing for the local database.');
    }
    if (apply && gmailConnected && !gmailRuntimeReady) {
      throw new Error('Gmail is connected in the source profile. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the source environment file so its refresh token can work locally.');
    }
    const summary = {
      sourceUsers: users.map((user) => ({ email: user.email, id: user.id })),
      targetUser: ownerEmail,
      counts: {
        agentRuns: runs.length, jobs: canonicalJobs.size, applications: applications.length, aiLogs: logs.length,
        jobEvents: events.length, waitpoints: waitpoints.length, submissionIntents: intents.length,
        applyRuns: applyRuns.length, applyTasks: applyTasks.length, profileNodes: profileNodes.length,
        runCosts: costs.length, deadLetters: deadLetters.length, sourceRuns: sourceRuns.length,
        encryptedKeys: encryptedCredentialsAvailable ? apiKeys.length : 0,
      },
      skipped: encryptedCredentialsAvailable ? [] : ['API keys, browser cookies, and Gmail refresh token require APP_ENCRYPTION_KEY from the source environment.'],
      mode: apply ? 'applied' : 'dry-run',
    };

    if (!apply) {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(reportFile(), `${JSON.stringify(summary, null, 2)}\n`);
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const mergedPreferences = [fallback.preferences_json, primary.preferences_json]
      .filter(Boolean)
      .reduce<Record<string, unknown>>((merged, raw) => {
        try { return { ...merged, ...JSON.parse(raw!) }; } catch { return merged; }
      }, {});
    const owner = await target.user.upsert({
      where: { email: ownerEmail },
      update: {
        name: primary.name || ownerName,
        cv_text: primary.cv_text || fallback.cv_text,
        cv_filename: primary.cv_filename || fallback.cv_filename,
        cv_mime: primary.cv_mime || fallback.cv_mime,
        cv_file: primary.cv_file || fallback.cv_file,
        preferences_json: Object.keys(mergedPreferences).length ? JSON.stringify(mergedPreferences) : null,
        default_provider: primary.default_provider || fallback.default_provider,
        default_model: primary.default_model || fallback.default_model,
        premium_model: primary.premium_model || fallback.premium_model,
        image: primary.image || fallback.image,
        gmail_email: encryptedCredentialsAvailable ? (primary.gmail_email || fallback.gmail_email) : null,
        gmail_refresh_token: encryptedCredentialsAvailable && localEncryptionKey && (primary.gmail_refresh_token || fallback.gmail_refresh_token)
          ? reencryptSecret(primary.gmail_refresh_token || fallback.gmail_refresh_token, sourceEncryptionKey!, localEncryptionKey)
          : null,
      },
      create: {
        email: ownerEmail, name: primary.name || ownerName,
        cv_text: primary.cv_text || fallback.cv_text,
        cv_filename: primary.cv_filename || fallback.cv_filename,
        cv_mime: primary.cv_mime || fallback.cv_mime,
        cv_file: primary.cv_file || fallback.cv_file,
        preferences_json: Object.keys(mergedPreferences).length ? JSON.stringify(mergedPreferences) : null,
        default_provider: primary.default_provider || fallback.default_provider,
        default_model: primary.default_model || fallback.default_model,
        premium_model: primary.premium_model || fallback.premium_model,
        image: primary.image || fallback.image,
        gmail_email: encryptedCredentialsAvailable ? (primary.gmail_email || fallback.gmail_email) : null,
        gmail_refresh_token: encryptedCredentialsAvailable && localEncryptionKey && (primary.gmail_refresh_token || fallback.gmail_refresh_token)
          ? reencryptSecret(primary.gmail_refresh_token || fallback.gmail_refresh_token, sourceEncryptionKey!, localEncryptionKey)
          : null,
      },
    });
    const owned = <T extends { user_id: string }>(rows: T[]) => rows.map((row) => ({ ...row, user_id: owner.id }));
    const jobRows = [...canonicalJobs.values()].map((job) => ({ ...job, user_id: owner.id }));

    await target.agentRun.createMany({ data: owned(runs), skipDuplicates: true });
    await target.job.createMany({ data: jobRows, skipDuplicates: true });
    await target.application.createMany({ data: owned(applications).map((row) => ({ ...row, job_id: remapJobKey(jobIdMap, row.job_id) })), skipDuplicates: true });
    await target.aiLog.createMany({ data: owned(logs).map((row) => ({ ...row, job_id: row.job_id ? remapJobKey(jobIdMap, row.job_id) : null })), skipDuplicates: true });
    await target.jobEvent.createMany({ data: owned(events).map((row) => ({ ...row, job_key: remapJobKey(jobIdMap, row.job_key), payload: requiredJson(row.payload) })), skipDuplicates: true });
    await target.waitpoint.createMany({ data: owned(waitpoints).map((row) => ({ ...row, job_key: remapJobKey(jobIdMap, row.job_key), prompt: requiredJson(row.prompt), resolution: nullableJson(row.resolution) })), skipDuplicates: true });
    await target.submissionIntent.createMany({ data: owned(intents).map((row) => ({ ...row, job_key: remapJobKey(jobIdMap, row.job_key) })), skipDuplicates: true });
    await target.applyRun.createMany({ data: owned(applyRuns), skipDuplicates: true });
    await target.applyTask.createMany({ data: owned(applyTasks).map((row) => ({ ...row, job_id: remapJobKey(jobIdMap, row.job_id), stage_report: nullableJson(row.stage_report) })), skipDuplicates: true });
    await target.profileNode.createMany({ data: owned(profileNodes).map((row) => ({ ...row, value: requiredJson(row.value) })), skipDuplicates: true });
    await target.runCost.createMany({ data: owned(costs), skipDuplicates: true });
    await target.deadLetter.createMany({ data: owned(deadLetters).map((row) => ({ ...row, payload: requiredJson(row.payload) })), skipDuplicates: true });
    await target.sourceRun.createMany({ data: owned(sourceRuns), skipDuplicates: true });
    if (encryptedCredentialsAvailable && localEncryptionKey) {
      await target.apiKey.createMany({
        data: apiKeys.map((row) => ({
          ...row,
          user_id: owner.id,
          ciphertext: reencryptSecret(row.ciphertext, sourceEncryptionKey!, localEncryptionKey)!,
        })),
        skipDuplicates: true,
      });
    }

    if (encryptedCredentialsAvailable) {
      const runtimePath = path.join(stateDir, 'runtime.env');
      const current = fs.existsSync(runtimePath) ? fs.readFileSync(runtimePath, 'utf8') : '';
      const runtimeKeys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'AI_GATEWAY_API_KEY', 'BROWSERBASE_API_KEY', 'BROWSERBASE_PROJECT_ID', 'OPENAI_API_KEY'];
      const withoutOldValues = current.split(/\r?\n/).filter((line) => !runtimeKeys.some((key) => line.startsWith(`${key}=`))).join('\n');
      const importedRuntimeValues = runtimeKeys
        .map((key) => [key, sourceEnv[key]] as const)
        .filter(([, value]) => usable(value))
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
      fs.writeFileSync(runtimePath, `${withoutOldValues.trim()}\n${importedRuntimeValues}\n`);
    }

    const after = {
      jobs: await target.job.count({ where: { user_id: owner.id } }),
      applications: await target.application.count({ where: { user_id: owner.id } }),
      events: await target.jobEvent.count({ where: { user_id: owner.id } }),
      applyTasks: await target.applyTask.count({ where: { user_id: owner.id } }),
      profileNodes: await target.profileNode.count({ where: { user_id: owner.id } }),
    };
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(reportFile(), `${JSON.stringify({ ...summary, after }, null, 2)}\n`);
    console.log(JSON.stringify({ ...summary, after }, null, 2));
  } finally {
    await source.$disconnect();
    await target.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
