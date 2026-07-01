import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  await runAsOperator(async () => {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ApplyRun" (
        "id" TEXT NOT NULL,
        "user_id" TEXT NOT NULL DEFAULT '',
        "status" TEXT NOT NULL DEFAULT 'RUNNING',
        "mode" TEXT NOT NULL DEFAULT 'FULL_AUTOPILOT',
        "speed_profile" TEXT NOT NULL DEFAULT 'AGGRESSIVE_HUMAN',
        "total" INTEGER NOT NULL DEFAULT 0,
        "submitted_count" INTEGER NOT NULL DEFAULT 0,
        "unverified_count" INTEGER NOT NULL DEFAULT 0,
        "blocked_count" INTEGER NOT NULL DEFAULT 0,
        "failed_count" INTEGER NOT NULL DEFAULT 0,
        "settings_json" TEXT,
        "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "ended_at" TIMESTAMP(3),
        "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "ApplyRun_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ApplyTask" (
        "id" TEXT NOT NULL,
        "user_id" TEXT NOT NULL DEFAULT '',
        "apply_run_id" TEXT NOT NULL,
        "job_id" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'QUEUED',
        "phase" TEXT,
        "provider" TEXT,
        "attempt_count" INTEGER NOT NULL DEFAULT 0,
        "next_attempt_at" TIMESTAMP(3),
        "lease_until" TIMESTAMP(3),
        "worker_id" TEXT,
        "live_view_url" TEXT,
        "browser_session_id" TEXT,
        "stage_report" JSONB,
        "last_error" TEXT,
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "ApplyTask_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'ApplyTask_apply_run_id_fkey'
        ) THEN
          ALTER TABLE "ApplyTask"
          ADD CONSTRAINT "ApplyTask_apply_run_id_fkey"
          FOREIGN KEY ("apply_run_id") REFERENCES "ApplyRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ApplyRun_user_id_idx" ON "ApplyRun"("user_id");`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ApplyRun_status_started_at_idx" ON "ApplyRun"("status", "started_at");`);
    await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ApplyTask_apply_run_id_job_id_key" ON "ApplyTask"("apply_run_id", "job_id");`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ApplyTask_user_id_status_idx" ON "ApplyTask"("user_id", "status");`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ApplyTask_status_next_attempt_at_idx" ON "ApplyTask"("status", "next_attempt_at");`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ApplyTask_job_id_idx" ON "ApplyTask"("job_id");`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ApplyTask_apply_run_id_idx" ON "ApplyTask"("apply_run_id");`);
  });

  return NextResponse.json({ success: true });
}

