import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { resolveLlmForUser, scoreJob } from '@/lib/ai-tasks';
import { profileHighlights } from '@/lib/profile';
import { parsePreferences, preferenceSummary } from '@/lib/preferences';
import { recordEvent, JobEventType } from '@/lib/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// One run scores at most ~30 fetched jobs, so a busy board accumulates hundreds of
// unscored FETCHED jobs (shown as "—"). This drains that backlog a batch at a time —
// the client calls it in a loop until `remaining` is 0. Grounded in the real CV +
// profile, exactly like the run's SCORE phase.
const BATCH = 25;

export async function POST() {
  try {
    return await withUser(async (user) => {
      if (!user.cv_text?.trim()) {
        return NextResponse.json({ success: false, error: 'Lägg till ditt CV först.' }, { status: 400 });
      }
      const llm = await resolveLlmForUser(user);
      if (!llm) {
        return NextResponse.json({ success: false, error: 'Ingen aktiv API-nyckel — lägg till en i inställningarna.' }, { status: 400 });
      }

      // AiLog.run_id is a required FK to AgentRun — reuse one sentinel "manual" run
      // per user so scoring logs have a real parent (same pattern as ad-hoc drafts).
      const adhoc = await prisma.agentRun.upsert({
        where: { id: `adhoc-${user.id}` },
        create: {
          id: `adhoc-${user.id}`,
          user_id: user.id,
          status: 'COMPLETED',
          instructions: 'Manuell poängsättning / utkast på begäran',
          ended_at: new Date(),
        },
        update: {},
      });

      const prefs = preferenceSummary(parsePreferences(user.preferences_json));
      const jobs = await prisma.job.findMany({
        where: { status: 'FETCHED' },
        orderBy: { created_at: 'asc' },
        take: BATCH,
      });

      let scored = 0;
      for (const job of jobs) {
        try {
          const highlights = await profileHighlights(user.id, `${job.title} ${job.description}`);
          const ctx = [prefs, highlights].filter(Boolean).join('\n\n');
          const { score } = await scoreJob(llm.score, job.id, job.description, user.cv_text, adhoc.id, ctx);
          await prisma.job.update({ where: { id: job.id }, data: { score, status: 'SCORED' } });
          await recordEvent({ jobKey: job.id, type: JobEventType.SCORED, payload: { score }, source: 'agent' });
          scored++;
        } catch (e) {
          console.error('score/backlog failed for', job.id, e instanceof Error ? e.message : e);
        }
      }
      const remaining = await prisma.job.count({ where: { status: 'FETCHED' } });
      return NextResponse.json({ success: true, scored, remaining });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Score failed';
    console.error('score/backlog failed:', error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
