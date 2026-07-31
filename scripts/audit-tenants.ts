/**
 * Tenant/Ownership Audit Script
 *
 * Audits existing user rows, their relationships, and creates a report.
 * No automatic merge or deletion — just an inventory.
 */
import Database from 'better-sqlite3';
import path from 'node:path';

const DB_PATH = path.resolve(process.env.HOME || '/Users/zina', '.nexus-data/nexus-v3.db');

type CountRow = { c: number };
type AuditUser = {
  id: string;
  email: string | null;
  name: string;
  is_quarantined: number;
  quarantine_reason: string | null;
  created_at: string;
  updated_at: string;
  has_cv: 'YES' | 'NO';
  has_gmail: 'YES' | 'NO';
  has_facts: 'YES' | 'NO';
  has_answers: 'YES' | 'NO';
};

function main() {
  const db = new Database(DB_PATH, { readonly: true });
  db.pragma('journal_mode = WAL');

  console.log('=== NEXUS TENANT AUDIT REPORT ===');
  console.log(`Database: ${DB_PATH}`);
  console.log(`Generated: ${new Date().toISOString()}`);
  console.log('');

  // 1. List all users
  const users = db.prepare(`
    SELECT id, email, name, is_quarantined, quarantine_reason, 
           created_at, updated_at,
           CASE WHEN cv_text IS NOT NULL AND cv_text != '' THEN 'YES' ELSE 'NO' END as has_cv,
           CASE WHEN gmail_email IS NOT NULL THEN 'YES' ELSE 'NO' END as has_gmail,
           CASE WHEN profile_facts_json IS NOT NULL THEN 'YES' ELSE 'NO' END as has_facts,
           CASE WHEN profile_answers_json IS NOT NULL THEN 'YES' ELSE 'NO' END as has_answers
    FROM User
    ORDER BY created_at
  `).all() as AuditUser[];

  console.log(`Total users: ${users.length}`);
  console.log('');
  
  for (const user of users) {
    console.log(`--- User: ${user.email || '(no email)'} (${user.id.slice(0, 8)}...) ---`);
    console.log(`  Name: ${user.name}`);
    console.log(`  Quarantined: ${user.is_quarantined ? 'YES' + (user.quarantine_reason ? ` (${user.quarantine_reason})` : '') : 'NO'}`);
    console.log(`  Has CV: ${user.has_cv}`);
    console.log(`  Has Gmail: ${user.has_gmail}`);
    console.log(`  Has Facts: ${user.has_facts}`);
    console.log(`  Has Answers: ${user.has_answers}`);
    console.log(`  Created: ${user.created_at}`);
    console.log(`  Updated: ${user.updated_at}`);

    // Count related data
    const jobCount = db.prepare('SELECT COUNT(*) as c FROM Job WHERE user_id = ?').get(user.id) as CountRow;
    const appCount = db.prepare('SELECT COUNT(*) as c FROM Application WHERE user_id = ?').get(user.id) as CountRow;
    const sessionCount = db.prepare('SELECT COUNT(*) as c FROM AutomationSession WHERE user_id = ?').get(user.id) as CountRow;
    const runCount = db.prepare('SELECT COUNT(*) as c FROM AutopilotRun WHERE user_id = ?').get(user.id) as CountRow;
    const factCount = db.prepare('SELECT COUNT(*) as c FROM CandidateFact WHERE user_id = ?').get(user.id) as CountRow;
    const answerCount = db.prepare('SELECT COUNT(*) as c FROM CandidateAnswer WHERE user_id = ?').get(user.id) as CountRow;
    const profileNodeCount = db.prepare('SELECT COUNT(*) as c FROM ProfileNode WHERE user_id = ?').get(user.id) as CountRow;
    const apiKeyCount = db.prepare('SELECT COUNT(*) as c FROM ApiKey WHERE user_id = ?').get(user.id) as CountRow;
    const waitpointCount = db.prepare('SELECT COUNT(*) as c FROM Waitpoint WHERE user_id = ?').get(user.id) as CountRow;
    const telegramCount = db.prepare('SELECT COUNT(*) as c FROM TelegramUpdate WHERE user_id = ?').get(user.id) as CountRow;
    const pairingCount = db.prepare('SELECT COUNT(*) as c FROM DevicePairing WHERE user_id = ?').get(user.id) as CountRow;

    console.log(`  Jobs: ${jobCount.c} | Applications: ${appCount.c} | Sessions: ${sessionCount.c} | Runs: ${runCount.c}`);
    console.log(`  CandidateFacts: ${factCount.c} | CandidateAnswers: ${answerCount.c} | ProfileNodes: ${profileNodeCount.c}`);
    console.log(`  ApiKeys: ${apiKeyCount.c} | Waitpoints: ${waitpointCount.c} | Telegram: ${telegramCount.c} | Pairings: ${pairingCount.c}`);
    console.log('');
  }

  // 2. Check for orphaned data (rows without matching user)
  const tables = [
    'Job', 'Application', 'AgentRun', 'AutopilotRun', 'AutomationSession',
    'ApplyRun', 'ApplyTask', 'ApplicationQueueItem', 'EvaluationTask',
    'JobEvent', 'Waitpoint', 'SubmissionIntent', 'SubmissionEvidence',
    'SideEffectGrant', 'SubmitQuotaReservation', 'CandidateFact',
    'CandidateAnswer', 'CandidateFactRevision', 'CandidateAnswerRevision',
    'CandidateProfileSnapshot', 'JobAssessment', 'ShortlistEntry',
    'ProfileNode', 'ApiKey', 'BudgetReservation', 'ModelCallAttempt',
    'BrowserLease', 'PortalCredential', 'TelegramUpdate', 'DevicePairing',
    'ApplicationReport', 'ApplicationFieldAudit', 'ApplicationArtifactAudit',
    'ExternalAgentRun', 'PreparedBrowserAction', 'ServiceHeartbeat',
    'DeliveryOutbox', 'DeadLetter', 'RunCost', 'JobSourceConfig'
  ];

  console.log('--- Orphaned Data Check ---');
  for (const table of tables) {
    try {
      const result = db.prepare(`
        SELECT COUNT(*) as c FROM "${table}" 
        WHERE user_id IS NOT NULL AND user_id != '' 
        AND user_id NOT IN (SELECT id FROM User)
      `).get() as CountRow;
      if (result.c > 0) {
        console.log(`  ${table}: ${result.c} orphaned rows (user_id not in User table)`);
      }
    } catch {
      // Table might not exist yet
    }
  }

  // 3. Check for rows with empty user_id
  console.log('');
  console.log('--- Empty user_id Check ---');
  for (const table of tables) {
    try {
      const result = db.prepare(`
        SELECT COUNT(*) as c FROM "${table}" WHERE user_id = ''
      `).get() as CountRow;
      if (result.c > 0) {
        console.log(`  ${table}: ${result.c} rows with empty user_id`);
      }
    } catch {
      // Table might not exist yet
    }
  }

  // 4. Identify the two intended profiles
  console.log('');
  console.log('--- Profile Mapping Recommendation ---');
  const activeUsers = users.filter((user) => !user.is_quarantined);
  if (activeUsers.length === 0) {
    console.log('  No active, non-quarantined users found.');
  } else {
    for (const user of activeUsers) {
      console.log(`  Active profile: ${user.email || 'NO EMAIL'} (${user.id})`);
    }
  }
  if (users.length > activeUsers.length) {
    console.log(`  ${users.length - activeUsers.length} user(s) are quarantined or unclear — these should remain in quarantine.`);
  }

  console.log('');
  console.log('=== END AUDIT REPORT ===');

  db.close();
}

main();
