import { assertDisposableTestDatabase, assertExampleUser } from '../lib/scenario-runner-safety';

const EMAIL = process.argv[2] || 'test@example.com';
const WANTED = process.argv[3] ?? 'true';

assertDisposableTestDatabase('set-test-autonomous');
assertExampleUser(EMAIL, 'set-test-autonomous');

// Import Prisma and tenant only after the disposable-DB guard has passed.
const { prisma } = await import('../lib/db');
const { runAsOperator } = await import('../lib/tenant');

const autoSubmit = /^(true|1|yes|on)$/i.test(WANTED);
const user = await runAsOperator(() => prisma.user.findUnique({ where: { email: EMAIL } }));
if (!user) throw new Error(`User ${EMAIL} not found`);
const prefs = JSON.parse(user.preferences_json || '{}');
prefs.autonomy_enabled = true;
prefs.autonomy_mode = 'AUTONOMOUS';
prefs.auto_submit = autoSubmit;
prefs.daily_apply_cap = 3;
await runAsOperator(() => prisma.user.update({
  where: { id: user.id },
  data: { preferences_json: JSON.stringify(prefs) },
}));
console.log(`Updated ${EMAIL}: autonomy_enabled=${prefs.autonomy_enabled}, autonomy_mode=${prefs.autonomy_mode}, auto_submit=${prefs.auto_submit}, daily_apply_cap=${prefs.daily_apply_cap}`);
