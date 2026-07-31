/**
 * Explicit, tiny OpenRouter smoke test.
 *
 * This never opens a browser, fetches jobs, creates documents or performs a
 * side effect. It exists solely to verify the pinned DeepSeek route, Keychain
 * credential, cost reservation and reconciliation path with a fixed public
 * prompt. It intentionally leaves its durable audit rows in place.
 */
import { prisma } from '../lib/db';
import { resolveLlmForUser } from '../lib/ai-tasks';
import { runText } from '../lib/ai';
import { runtimeGate } from '../worker/src/modules/runtime-gate';
import { runWithTenant } from '../lib/tenant';

const userId = (process.env.NEXUS_PAID_SMOKE_USER_ID ?? '').trim();

async function main() {
  // The script is intentionally a local desktop diagnostic. This enables the
  // existing Keychain adapter without weakening the packaged app's policy.
  if (process.platform === 'darwin') process.env.NEXUS_LOCAL_MODE = 'true';
  if (process.env.NEXUS_ALLOW_PAID_MODEL_TESTS !== 'true') {
    throw new Error('NEXUS_ALLOW_PAID_MODEL_TESTS=true is required');
  }
  if (!userId) throw new Error('NEXUS_PAID_SMOKE_USER_ID is required');
  if (!runtimeGate().blocked) throw new Error('NEXUS_PAID_SMOKE_REQUIRES_GLOBAL_PAUSE');

  try {
    await runWithTenant(userId, async () => {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new Error('NEXUS_PAID_SMOKE_USER_NOT_FOUND');
    const llm = await resolveLlmForUser(user);
    if (!llm) throw new Error('NEXUS_PAID_SMOKE_MODEL_CONSENT_OR_KEY_MISSING');

    const run = await prisma.autopilotRun.create({
      data: {
        user_id: user.id,
        run_type: 'MODEL_SMOKE',
        status: 'RUNNING',
        goal: 'Pinned OpenRouter text-route smoke test',
        budget_usd: 0.003,
        vision_budget_usd: 0,
      },
    });
    try {
      const result = await runText(llm.search, {
        system: 'Reply with exactly NEXUS_SMOKE_OK and nothing else.',
        prompt: 'NEXUS_SMOKE',
        maxTokens: 16,
        budget: { runId: run.id, node: 'PAID_TEXT_SMOKE', maxUsd: 0.0001 },
      });
      const total = await prisma.runCost.aggregate({ where: { user_id: user.id, run_id: run.id }, _sum: { usd: true } });
      const usd = total._sum.usd ?? 0;
      if (usd <= 0 || usd > 0.0001) throw new Error('NEXUS_PAID_SMOKE_COST_BOUND_FAILED');
      await prisma.autopilotRun.update({ where: { id: run.id }, data: { status: 'COMPLETED', spent_usd: usd, ended_at: new Date() } });
      // Do not echo model text, API metadata or account data to the terminal.
      console.log(`PAID_TEXT_SMOKE_OK:${usd.toFixed(6)}:${result.model}`);
    } catch (error) {
      await prisma.autopilotRun.update({ where: { id: run.id }, data: { status: 'FAILED_SYSTEM', ended_at: new Date() } }).catch(() => {});
      throw error;
    }
    });
  } finally {
    await prisma.$disconnect();
  }
}

void main();
