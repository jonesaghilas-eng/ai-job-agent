import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scoreMessage, queriesFor, type GmailConfirmationMatch } from './gmail-confirmations';

const baseJob = {
  id: 'job-1',
  user_id: 'user-1',
  title: 'Lagerarbetare sökes till Rosersberg',
  company: 'Athletic Work Nordic AB',
  apply_target: 'https://athleticwork.teamtailor.com/jobs/7993469-lagerarbetare-sokes-till-rosersberg/applications/new',
  url: 'https://arbetsformedlingen.se/platsbanken/annonser/31231193',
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
      from: 'Anton Ljusbol - Athletic Work <anton@athleticwork.teamtailor-mail.com>',
      snippet: 'Tack för din ansökan. Vi är superglada över ditt intresse för tjänsten som Lagerarbetare sökes till Rosersberg.',
      text: 'Hej Jones, Tack för din ansökan. Vi är superglada över ditt intresse för tjänsten som Lagerarbetare sökes till Rosersberg.',
    });

    const scored = scoreMessage(baseJob, message);
    assert.ok(scored, 'receipt should be scored');
    assert.equal((scored as GmailConfirmationMatch).signals.includes('confirmation_phrase'), true);
    assert.ok((scored as GmailConfirmationMatch).confidence >= 0.85);
  });

  it('rejects a confirmation email that matches a different company', () => {
    const message = msg({
      subject: 'Vi har mottagit din ansökan',
      from: 'Ikea Sverige <noreply@ikea.com>',
      snippet: 'Tack för din ansökan till tjänsten Säljare hos Ikea.',
      text: 'Tack för din ansökan. Vi är glada över ditt intresse för tjänsten Säljare hos Ikea.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('rejects a confirmation email that matches a different job title and company', () => {
    const message = msg({
      subject: 'Vi har mottagit din ansökan',
      from: 'Acme Corp <hr@acme.example>',
      snippet: 'Tack för din ansökan till tjänsten Kundtjänstmedarbetare.',
      text: 'Tack för din ansökan. Vi är glada över ditt intresse för tjänsten Kundtjänstmedarbetare hos Acme Corp.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('rejects unrelated emails without identity signals', () => {
    const message = msg({
      subject: 'Din beställning har skickats',
      from: 'Boozt <info@boozt.com>',
      snippet: 'Din beställning #12345 har skickats.',
      text: 'Din beställning #12345 har skickats och du kan följa din leverans.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('does not accept a generic "tack" without company, title or provider evidence', () => {
    const message = msg({
      subject: 'Tack för din ansökan',
      from: 'noreply@unknown.com',
      snippet: 'Tack för din ansökan. Vi återkommer.',
      text: 'Tack för din ansökan. Vi återkommer.',
    });

    assert.equal(scoreMessage(baseJob, message), null);
  });

  it('produces forgiving unquoted Gmail queries from company and title', () => {
    const queries = queriesFor(baseJob);
    assert.ok(queries.some((q) => q.includes('athletic work nordic')));
    assert.ok(queries.some((q) => q.includes('lagerarbetare sökes rosersberg')));
    assert.ok(queries.some((q) => q.includes('vi har mottagit din ansökan')));
    assert.equal(queries.some((q) => q.startsWith('"Athletic Work Nordic AB"')), false);
  });
});
