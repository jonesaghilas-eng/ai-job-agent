import { assertDisposableTestDatabase, assertExampleUser } from '../lib/scenario-runner-safety';

const email = process.argv[2] || 'test@example.com';

assertDisposableTestDatabase('enable-auto-submit');
assertExampleUser(email, 'enable-auto-submit');

const { prisma } = await import('../lib/db');
const { runAsOperator } = await import('../lib/tenant');

const user = await runAsOperator(() => prisma.user.findUnique({ where: { email } }));
if (!user) throw new Error('User not found');
const prefs = JSON.parse(user.preferences_json || '{}');
prefs.auto_submit = true;
await runAsOperator(() => prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(prefs) } }));
console.log(`auto_submit enabled for ${email}`);
