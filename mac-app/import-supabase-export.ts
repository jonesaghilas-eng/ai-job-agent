import fs from 'node:fs';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import dotenv from 'dotenv';
/* Export rows are untyped JSON from the authenticated SQL editor. */
/* eslint-disable @typescript-eslint/no-explicit-any */

const repo = path.resolve(import.meta.dirname, '..');
dotenv.config({ path: path.join(repo, '.nexus-local', 'runtime.env') });
const dir = process.argv[process.argv.indexOf('--dir') + 1] || '/tmp';
const dbUrl = process.env.LOCAL_DATABASE_URL || 'postgresql://nexus:nexus@127.0.0.1:54329/nexus';
const ownerEmail = (process.env.NEXUS_LOCAL_USER_EMAIL || 'jonesaghilas@gmail.com').toLowerCase();
const allowed = new Set(['jonesaghilas@gmail.com', 'jones.aghilas@gmail.com', 'zina.dabbab@gmail.com']);
function comparable(email: any) {
  const value = String(email || '').toLowerCase();
  const [local, domain] = value.split('@');
  return domain === 'gmail.com' ? `${local.replaceAll('.', '')}@${domain}` : value;
}

type ExportRow = Record<string, any>;
function rows(name: string): ExportRow[] {
  const file = path.join(dir, `nexus-export-${name}.json`);
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return parsed?.[0]?.data || [];
}
function date(value: any) { return value ? new Date(value) : undefined; }
function json(value: any) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

async function main() {
  const pool = new Pool({ connectionString: dbUrl, max: 2 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const sourceUsers = rows('User').filter((u) => allowed.has(String(u.email || '').toLowerCase()));
    if (!sourceUsers.length) throw new Error('No exported user rows found');
    const primary = sourceUsers.find((u) => comparable(u.email) === comparable(ownerEmail)) || sourceUsers[0];
    const fallback = sourceUsers.find((u) => u.cv_text || u.preferences_json) || primary;
    const owner = await prisma.user.upsert({
      where: { email: ownerEmail },
      update: {
        name: primary.name || fallback.name || 'Jones Dabbab',
        cv_text: primary.cv_text || '',
        cv_filename: primary.cv_filename,
        cv_mime: primary.cv_mime,
        cv_file: primary.cv_file,
        preferences_json: primary.preferences_json || fallback.preferences_json,
        default_provider: primary.default_provider || fallback.default_provider,
        default_model: primary.default_model || fallback.default_model,
        premium_model: primary.premium_model || fallback.premium_model,
        image: primary.image || fallback.image,
      },
      create: {
        email: ownerEmail, name: primary.name || fallback.name || 'Jones Dabbab',
        cv_text: primary.cv_text || '',
        cv_filename: primary.cv_filename,
        cv_mime: primary.cv_mime,
        cv_file: primary.cv_file,
        preferences_json: primary.preferences_json || fallback.preferences_json,
        default_provider: primary.default_provider || fallback.default_provider,
        default_model: primary.default_model || fallback.default_model,
        premium_model: primary.premium_model || fallback.premium_model,
        image: primary.image || fallback.image,
      },
    });
    const runs = rows('AgentRun');
    await prisma.agentRun.createMany({ data: runs.map((r) => ({ ...r, user_id: owner.id, started_at: date(r.started_at)!, ended_at: date(r.ended_at) })), skipDuplicates: true });
    const sourceJobs = rows('Job');
    const byUrl = new Map<string, ExportRow>();
    for (const job of sourceJobs) {
      const prior = byUrl.get(job.url);
      if (!prior || new Date(job.updated_at || 0) >= new Date(prior.updated_at || 0)) byUrl.set(job.url, job);
    }
    const jobIdMap = new Map<string, string>();
    for (const job of sourceJobs) jobIdMap.set(job.id, byUrl.get(job.url)?.id || job.id);
    const jobRows: Prisma.JobCreateManyInput[] = [...byUrl.values()].map((j) => ({
      id: j.id, user_id: owner.id, run_id: j.run_id || null,
      title: j.title || '', company: j.company || '', description: j.description || '', url: j.url || '',
      location: j.location || null, score: j.score ?? null, strategy_json: j.strategy_json || null,
      apply_method: j.apply_method || null, apply_target: j.apply_target || null, status: j.status || 'NEW',
      retry_count: j.retry_count || 0, last_error: j.last_error || null,
      created_at: date(j.created_at)!, updated_at: date(j.updated_at)!,
      next_retry_at: date(j.next_retry_at),
    }));
    await prisma.job.createMany({ data: jobRows, skipDuplicates: true });
    const applications = rows('Application');
    const applicationRows: Prisma.ApplicationCreateManyInput[] = applications.map((a) => ({
      id: a.id, user_id: owner.id, job_id: jobIdMap.get(a.job_id) || a.job_id,
      cover_letter: a.cover_letter || '', critique_json: a.critique_json || null, status: a.status || 'DRAFTED',
      timestamp: date(a.timestamp)!, updated_at: date(a.updated_at)!,
    }));
    await prisma.application.createMany({ data: applicationRows, skipDuplicates: true });
    const aiLogs = rows('AiLog');
    await prisma.aiLog.createMany({
      data: aiLogs.map((row) => ({
        ...row, user_id: owner.id, job_id: row.job_id ? (jobIdMap.get(row.job_id) || row.job_id) : null,
        created_at: date(row.created_at),
      })) as Prisma.AiLogCreateManyInput[],
      skipDuplicates: true,
    });
    const events = rows('JobEvent');
    await prisma.jobEvent.createMany({
      data: events.map((row) => ({
        ...row, user_id: owner.id, job_key: jobIdMap.get(row.job_key) || row.job_key,
        payload: json(row.payload), occurred_at: date(row.occurred_at),
      })) as Prisma.JobEventCreateManyInput[],
      skipDuplicates: true,
    });
    const waitpoints = rows('Waitpoint');
    await prisma.waitpoint.createMany({
      data: waitpoints.map((row) => ({
        ...row, user_id: owner.id, job_key: jobIdMap.get(row.job_key) || row.job_key,
        prompt: json(row.prompt), resolution: row.resolution == null ? Prisma.DbNull : json(row.resolution),
        created_at: date(row.created_at), resolved_at: date(row.resolved_at), expires_at: date(row.expires_at),
      })) as Prisma.WaitpointCreateManyInput[],
      skipDuplicates: true,
    });
    const intents = rows('SubmissionIntent');
    await prisma.submissionIntent.createMany({
      data: intents.map((row) => ({
        ...row, user_id: owner.id, job_key: jobIdMap.get(row.job_key) || row.job_key,
        created_at: date(row.created_at), in_flight_at: date(row.in_flight_at), verified_at: date(row.verified_at),
      })) as Prisma.SubmissionIntentCreateManyInput[],
      skipDuplicates: true,
    });
    const applyRuns = rows('ApplyRun');
    await prisma.applyRun.createMany({
      data: applyRuns.map((row) => ({
        ...row, user_id: owner.id, started_at: date(row.started_at), ended_at: date(row.ended_at), updated_at: date(row.updated_at),
      })) as Prisma.ApplyRunCreateManyInput[],
      skipDuplicates: true,
    });
    const applyTasks = rows('ApplyTask');
    await prisma.applyTask.createMany({
      data: applyTasks.map((row) => ({
        ...row, user_id: owner.id, job_id: jobIdMap.get(row.job_id) || row.job_id,
        stage_report: row.stage_report == null ? Prisma.DbNull : json(row.stage_report),
        next_attempt_at: date(row.next_attempt_at), lease_until: date(row.lease_until),
        created_at: date(row.created_at), updated_at: date(row.updated_at),
      })) as Prisma.ApplyTaskCreateManyInput[],
      skipDuplicates: true,
    });
    const profileNodes = rows('ProfileNode');
    await prisma.profileNode.createMany({
      data: profileNodes.map((row) => ({
        ...row, user_id: owner.id, value: json(row.value), created_at: date(row.created_at), updated_at: date(row.updated_at),
      })) as Prisma.ProfileNodeCreateManyInput[],
      skipDuplicates: true,
    });
    const costs = rows('RunCost');
    await prisma.runCost.createMany({ data: costs.map((row) => ({ ...row, user_id: owner.id, occurred_at: date(row.occurred_at) })) as Prisma.RunCostCreateManyInput[], skipDuplicates: true });
    const deadLetters = rows('DeadLetter');
    await prisma.deadLetter.createMany({ data: deadLetters.map((row) => ({ ...row, user_id: owner.id, payload: json(row.payload), created_at: date(row.created_at), resolved_at: date(row.resolved_at) })) as Prisma.DeadLetterCreateManyInput[], skipDuplicates: true });
    const sourceRuns = rows('SourceRun');
    await prisma.sourceRun.createMany({ data: sourceRuns.map((row) => ({ ...row, user_id: owner.id, started_at: date(row.started_at), finished_at: date(row.finished_at) })) as Prisma.SourceRunCreateManyInput[], skipDuplicates: true });
    const counts = {
      users: await prisma.user.count({ where: { email: ownerEmail } }),
      jobs: await prisma.job.count({ where: { user_id: owner.id } }),
      applications: await prisma.application.count({ where: { user_id: owner.id } }),
      agentRuns: await prisma.agentRun.count({ where: { user_id: owner.id } }),
      aiLogs: await prisma.aiLog.count({ where: { user_id: owner.id } }),
      events: await prisma.jobEvent.count({ where: { user_id: owner.id } }),
      waitpoints: await prisma.waitpoint.count({ where: { user_id: owner.id } }),
      applyRuns: await prisma.applyRun.count({ where: { user_id: owner.id } }),
      applyTasks: await prisma.applyTask.count({ where: { user_id: owner.id } }),
      profileNodes: await prisma.profileNode.count({ where: { user_id: owner.id } }),
      exportedUsers: sourceUsers.length,
      exportedJobs: sourceJobs.length,
      exportedApplications: applications.length,
      skippedEncryptedApiKeys: !fs.existsSync(path.join(dir, 'nexus-export-ApiKey.json')),
    };
    const reportDir = path.join(repo, '.nexus-local'); fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'migration-report.json'), JSON.stringify({ mode: 'json-export', owner: ownerEmail, counts }, null, 2));
    console.log(JSON.stringify(counts, null, 2));
  } finally { await prisma.$disconnect(); await pool.end(); }
}
main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
