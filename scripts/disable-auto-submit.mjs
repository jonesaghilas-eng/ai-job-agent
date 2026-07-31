import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const email = process.argv[2] || 'test@example.com';
const user = await runAsOperator(() => prisma.user.findUnique({ where: { email } }));
if (!user) throw new Error('User not found');
const prefs = JSON.parse(user.preferences_json || '{}');
prefs.auto_submit = false;
await runAsOperator(() => prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(prefs) } }));
console.log(`auto_submit disabled for ${email}`);
