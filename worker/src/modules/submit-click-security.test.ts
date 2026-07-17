import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ElementHandle, Page } from 'playwright';
import { clickSubmit } from './submit-auth.js';

function candidate(args: {
  label: string;
  formText?: string;
  fieldCount?: number;
  hasPassword?: boolean;
  hasApplicationControl?: boolean;
  hasEmail?: boolean;
  failAfterDispatch?: boolean;
}) {
  let evaluations = 0;
  let dispatches = 0;
  const handle = {
    evaluate: async () => {
      evaluations += 1;
      if (evaluations === 1) {
        return {
          label: args.label,
          href: null,
          disabled: false,
          visible: true,
          occluded: false,
        };
      }
      if (evaluations === 2) {
        return {
          label: args.label,
          formText: args.formText ?? '',
          fieldCount: args.fieldCount ?? 3,
          hasPassword: args.hasPassword ?? false,
          hasApplicationControl: args.hasApplicationControl ?? true,
          hasEmail: args.hasEmail ?? true,
        };
      }
      dispatches += 1;
      if (args.failAfterDispatch) throw new Error('execution context destroyed by navigation');
      return true;
    },
    scrollIntoViewIfNeeded: async () => {},
  } as unknown as ElementHandle;
  return { handle, dispatches: () => dispatches };
}

function page(handles: ElementHandle[]): Page {
  const value = {
    frames: () => [value],
    mainFrame: () => value,
    $$: async () => handles,
  };
  return value as unknown as Page;
}

describe('single deterministic final-submit dispatch', () => {
  it('never tries a second control when navigation loses the first acknowledgement', async () => {
    const first = candidate({ label: 'Submit application', failAfterDispatch: true });
    const second = candidate({ label: 'Submit application' });
    const result = await clickSubmit(page([first.handle, second.handle]), async () => true);

    assert.equal(result.clicked, true);
    assert.equal(first.dispatches(), 1);
    assert.equal(second.dispatches(), 0);
  });

  it('rejects a generic newsletter submit before dispatch', async () => {
    const newsletter = candidate({
      label: 'Submit',
      formText: 'Newsletter Subscribe for marketing offers',
      fieldCount: 1,
      hasApplicationControl: false,
      hasEmail: true,
    });
    const result = await clickSubmit(page([newsletter.handle]), async () => true);

    assert.equal(result.clicked, false);
    assert.equal(result.strategy, 'unsafe_or_ambiguous_submit_candidate');
    assert.equal(newsletter.dispatches(), 0);
  });

  it('does not dispatch after the last-moment authority check fails', async () => {
    const final = candidate({ label: 'Skicka ansökan' });
    const result = await clickSubmit(page([final.handle]), async () => false);

    assert.equal(result.clicked, false);
    assert.equal(result.strategy, 'authority_lost_before_dispatch');
    assert.equal(final.dispatches(), 0);
  });
});
