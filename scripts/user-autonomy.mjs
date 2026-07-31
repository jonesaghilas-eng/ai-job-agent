import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const email = process.argv[2] || 'test@example.com';
const user = await runAsOperator(() => prisma.user.findUnique({ where: { email }, select: { preferences_json: true } }));
const prefs = JSON.parse(user?.preferences_json || '{}');
console.log(JSON.stringify({
  email,
  autonomy_enabled: prefs.autonomy_enabled,
  autonomy_mode: prefs.autonomy_mode,
  auto_submit: prefs.auto_submit,
}, null, 2));
