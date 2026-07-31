import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { googleStartNeedsCurrentSession } from './route';

describe('Google profile selection session boundary', () => {
  it('permits native-bootstrap profile reauthentication before a web session exists', () => {
    assert.equal(googleStartNeedsCurrentSession('REAUTH'), false);
    assert.equal(googleStartNeedsCurrentSession('LINK_IDENTITY'), false);
  });

  it('requires a current profile session only when adding Gmail capability', () => {
    assert.equal(googleStartNeedsCurrentSession('GMAIL'), true);
    assert.equal(googleStartNeedsCurrentSession('IDENTITY'), false);
    assert.equal(googleStartNeedsCurrentSession('BOTH'), false);
  });
});
