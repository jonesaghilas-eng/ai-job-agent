import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scoreMessage, queriesFor, type GmailConfirmationMatch } from './gmail-confirmations';

const baseJob = {
  id: 'job-1',
  user_id: 'user-1',
  title: 'Testare sökes till Exempelstad',
  company: 'Nexus Test AB',
  apply_target: 'https://example-portal.test/jobs/123/apply',
  url: 'https://example.test/jobs/12345',
  updated_at: new Date(),
};

function msg(overrides: Partial<{ subject: string; from: string; snippet: string; text: string }> = {}): {
  headers: Record<string, string>;
  snippet: string;
  text: string;
} {
  return {
    headers: {
      subject: overrides.subject ?? '',
      from: overrides.from ?? '',
    },
    snippet: overrides.snippet ?? '',
    text: overrides.text ?? '',
  };
}

describe('gmail confirmation matching', () => {
  it('recognises a Swedish "Vi har mottagit din ansökan" receipt', () => {
    const message = msg({
      subject: 'Vi har mottagit din ansökan',
      from: 'Example Recruiter - Example Company <recruiter@example-portal.example>',
      snippet: 'Tack för din ansökan. Vi är superglada över ditt intresse för tjänsten som Testare sökes till Exempelstad.',
      text: 'Hej Jones, Tack för din ansökan. Vi är superglada över ditt intresse för tjänsten som Testare sökes till Exempelstad.',
    });

    const scored = scoreMessage(baseJob, message);
    assert.ok(scored, 'receipt should be scored');
    assert.equal((scored as GmailConfirmationMatch).signals.includes('confirmation_phrase'), true);
    assert.ok((scored as GmailConfirmationMatch).confidence >= 0.85);
  });

  it('rejects a confirmation email that matches a different company', () => {
    const message = msg({
      subject: 'Vi har mottagit din ansökan',
      from: 'Rival AB <noreply@rival.example>',
      snippet: 'Tack för din ansökan till tjänsten Säljare hos Rival.',
      text: 'Tack för din ansökan. Vi är glada över ditt intresse för tjänsten Säljare hos Rival.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('rejects a confirmation email that matches a different job title and company', () => {
    const message = msg({
      subject: 'Vi har mottagit din ansökan',
      from: 'Another Corp <hr@another.example>',
      snippet: 'Tack för din ansökan till tjänsten Kundtjänstmedarbetare.',
      text: 'Tack för din ansökan. Vi är glada över ditt intresse för tjänsten Kundtjänstmedarbetare hos Another Corp.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('rejects unrelated emails without identity signals', () => {
    const message = msg({
      subject: 'Din beställning har skickats',
      from: 'Shop Example <info@shop.example>',
      snippet: 'Din beställning #12345 har skickats.',
      text: 'Din beställning #12345 har skickats och du kan följa din leverans.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('does not accept a generic "tack" without company, title or provider evidence', () => {
    const message = msg({
      subject: 'Tack för din ansökan',
      from: 'noreply@example.com',
      snippet: 'Tack för din ansökan. Vi återkommer.',
      text: 'Tack för din ansökan. Vi återkommer.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('produces forgiving unquoted Gmail queries from company and title', () => {
    const queries = queriesFor(baseJob);
    assert.ok(queries.some((q) => q.includes('nexus test')));
    assert.ok(queries.some((q) => q.includes('testare sökes exempelstad')));
    assert.ok(queries.some((q) => q.includes('vi har mottagit din ansökan')));
    assert.equal(queries.some((q) => q.startsWith('"Nexus Test AB"')), false);
  });
});
