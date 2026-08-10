#!/usr/bin/env tsx
import 'dotenv/config';
import { collectProductionInventory, recordOperatorReview } from '../lib/ops/inventory';
import { runAsOperator } from '../lib/tenant';

function showUsage() {
  console.log(`Usage: scripts/ops-inventory.ts [--review --item <id> --user <userId> --operator <operatorId> --reason <reason>]`);
  console.log(`  (default)                dry-run inventory report; no rows are modified`);
  console.log(`  --review                 record an INVENTORY_REVIEWED JobEvent for an item; does not mutate the item`);
  process.exit(1);
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required to read the inventory.');
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const isReview = args.includes('--review');
  if (isReview) {
    const itemId = args[args.indexOf('--item') + 1];
    const userId = args[args.indexOf('--user') + 1];
    const operatorId = args[args.indexOf('--operator') + 1];
    const reason = args[args.indexOf('--reason') + 1];

    if (!itemId || !userId || !operatorId || !reason) {
      showUsage();
    }

    const result = await runAsOperator(() => recordOperatorReview(itemId, userId, operatorId, reason));
    console.log(`Recorded operator review for item ${itemId}; eventId=${result.eventId}`);
    console.log('The underlying item was not modified.');
    return;
  }

  if (args.length > 0 && !args.includes('--help')) {
    console.error('This CLI only supports dry-run inventory reports or a single --review action.');
    console.error('Archive/resolve are not available from the command line; use the operator API.');
    process.exit(1);
  }

  const inventory = await runAsOperator(() => collectProductionInventory(true));

  console.log(`Dry-run inventory generated at ${inventory.generatedAt.toISOString()}`);
  console.log(`Total items: ${inventory.items.length}`);
  for (const [disposition, count] of Object.entries(inventory.totals)) {
    console.log(`  ${disposition}: ${count}`);
  }

  const byKind: Record<string, Record<string, number>> = {};
  for (const item of inventory.items) {
    byKind[item.kind] ??= {};
    byKind[item.kind][item.disposition] = (byKind[item.kind][item.disposition] ?? 0) + 1;
  }
  console.log('\nBy kind and disposition:');
  for (const [kind, dispositions] of Object.entries(byKind)) {
    console.log(`  ${kind}:`);
    for (const [disposition, count] of Object.entries(dispositions)) {
      console.log(`    ${disposition}: ${count}`);
    }
  }

  console.log('\nFirst 20 item references (id, kind, disposition):');
  for (const item of inventory.items.slice(0, 20)) {
    console.log(`  ${item.id} ${item.kind} ${item.disposition} (${item.status})`);
  }

  console.log('\nNo data was modified. This script is read-only; archive/resolve must use the operator API with per-item confirmation.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
