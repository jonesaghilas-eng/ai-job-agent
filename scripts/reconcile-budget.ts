#!/usr/bin/env tsx
import 'dotenv/config';
import path from 'node:path';
import { assertDisposableTestDatabase } from '../lib/scenario-runner-safety';

function argvValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

function argvValues(flag: string): string[] {
  return process.argv
    .map((arg, i) => (arg === flag && process.argv[i + 1] ? process.argv[i + 1] : null))
    .filter((v): v is string => v != null);
}

function ensureIsolatedStateDir(): void {
  const dbUrl = process.env.DATABASE_URL;
  if (dbUrl && dbUrl.startsWith('file:') && !process.env.NEXUS_ISOLATED_STATE_DIR) {
    const dbPath = path.normalize(dbUrl.replace(/^file:/, ''));
    process.env.NEXUS_ISOLATED_STATE_DIR = path.dirname(dbPath);
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const json = process.argv.includes('--json');
  const yes = process.argv.includes('--yes');
  const reservationIds = argvValues('--reservation-id');
  const userId = argvValue('--user-id');
  const planHash = argvValue('--confirm-plan');

  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required to read the budget state.');
    process.exit(1);
  }

  // The reconciliation script may read or mutate the database.  It must only
  // run against a disposable, isolated test database.
  ensureIsolatedStateDir();
  assertDisposableTestDatabase('reconcile-budget');

  if (apply) {
    if (reservationIds.length === 0) {
      throw new Error('--apply requires at least one explicit --reservation-id');
    }
    if (!userId) {
      throw new Error('--apply requires --user-id');
    }
    if (!planHash) {
      throw new Error('--apply requires --confirm-plan <hash>');
    }
    if (!yes) {
      throw new Error('--apply requires --yes to confirm the per-reservation operator action');
    }
  }

  // Import the reconciliation library only after the disposable-DB guard passes.
  const {
    identifyReconcilableReservations,
    computePlanHash,
    applyReconciliation,
  } = await import('../lib/budget-reconciliation');

  const filters = reservationIds.length > 0 || userId
    ? { reservationIds, userId }
    : undefined;

  const { actions, untouched } = await identifyReconcilableReservations(filters);
  const currentPlanHash = computePlanHash(actions);

  if (!apply) {
    if (json) {
      console.log(JSON.stringify({ dryRun: true, planHash: currentPlanHash, actions, untouched }, null, 2));
    } else {
      console.log(`Dry run. ${actions.length} reservation(s) can be automatically reconciled, ${untouched.length} left untouched.`);
      console.log(`Plan hash: ${currentPlanHash}`);
      if (actions.length > 0) {
        console.log('\nProposed actions:');
        for (const action of actions) {
          console.log(`- ${action.reservationId} (${action.reason}): ${JSON.stringify(action.proposed)}`);
        }
      }
      if (untouched.length > 0) {
        console.log('\nReservations left untouched:');
        for (const action of untouched) {
          console.log(`- ${action.reservationId} (${action.reason}): ${JSON.stringify(action.proposed)}`);
        }
      }
      console.log('\nTo apply, run with --apply --yes --reservation-id <id> --user-id <user> --confirm-plan <hash>');
    }
    return;
  }

  const result = await applyReconciliation({ filters, planHash: planHash! });

  if (json) {
    console.log(JSON.stringify({ dryRun: false, planHash, result }, null, 2));
  } else {
    console.log(`Performed ${result.performed} reconciliation action(s), skipped ${result.skipped}.`);
    for (const d of result.details) {
      console.log(`- ${d.reservationId} (${d.reason}): ${d.changed} row(s) changed`);
    }
  }
}

main().catch((error) => {
  console.error('Reconciliation failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
