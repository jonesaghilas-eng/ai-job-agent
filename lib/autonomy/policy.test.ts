import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTONOMY_POLICY_VERSION,
  DEFAULT_AUTONOMY_POLICY,
  getAutonomyPolicy,
  policyHash,
  canSubmit,
  canSendEmail,
  canCreatePortalAccount,
  canUploadCv,
  canAcceptTerms,
  effectiveEngineOrder,
  isSourceAllowed,
} from './policy';

describe('AutonomyPolicy', () => {
  it('defaults to disabled submit rights until consented', () => {
    const policy = getAutonomyPolicy({});
    assert.equal(policy.enabled, false);
    assert.equal(policy.mode, 'REVIEW_EACH');
    assert.equal(policy.paused, false);
    assert.equal(canSubmit(policy, true), false);
    assert.equal(canSendEmail(policy, true), false);
    assert.equal(canCreatePortalAccount(policy), false);
    assert.equal(canUploadCv(policy), false);
    assert.equal(canAcceptTerms(policy), false);
  });

  it('requires the matching autonomy policy version to honor consents', () => {
    const withOldVersion = getAutonomyPolicy({
      autonomy_policy_version: 'old-version',
      submit_consent_version: AUTONOMY_POLICY_VERSION,
      auto_submit: true,
    });
    assert.equal(canSubmit(withOldVersion, true), false);
  });

  it('grants submit when the policy version and consent match', () => {
    const policy = getAutonomyPolicy({
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      autonomy_enabled: true,
      autonomy_mode: 'AUTONOMOUS',
      submit_consent_version: AUTONOMY_POLICY_VERSION,
      auto_submit: true,
    });
    assert.equal(canSubmit(policy, true), true);
    assert.equal(canSubmit(policy, false), false);
  });

  it('grants email send when consented and auto_apply is true', () => {
    const policy = getAutonomyPolicy({
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      autonomy_enabled: true,
      autonomy_mode: 'AUTONOMOUS',
      email_send_consent_version: AUTONOMY_POLICY_VERSION,
      auto_apply: true,
    });
    assert.equal(canSendEmail(policy, true), true);
    assert.equal(canSendEmail(policy, false), false);
  });

  it('pausing disables every right regardless of consent', () => {
    const policy = getAutonomyPolicy({
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      autonomy_mode: 'AUTONOMOUS',
      submit_consent_version: AUTONOMY_POLICY_VERSION,
      email_send_consent_version: AUTONOMY_POLICY_VERSION,
      portal_account_consent_version: AUTONOMY_POLICY_VERSION,
      cv_upload_consent_version: AUTONOMY_POLICY_VERSION,
      terms_consent_version: AUTONOMY_POLICY_VERSION,
      auto_submit: true,
      auto_apply: true,
      autonomy_paused: true,
    });
    assert.equal(canSubmit(policy, true), false);
    assert.equal(canSendEmail(policy, true), false);
    assert.equal(canCreatePortalAccount(policy), false);
    assert.equal(canUploadCv(policy), false);
    assert.equal(canAcceptTerms(policy), false);
  });

  it('OFF disables safe background work and REVIEW_EACH blocks every irreversible right', () => {
    const off = getAutonomyPolicy({ autonomy_mode: 'OFF' });
    assert.equal(off.enabled, false);
    const review = getAutonomyPolicy({
      autonomy_mode: 'REVIEW_EACH',
      autonomy_enabled: true,
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      submit_consent_version: AUTONOMY_POLICY_VERSION,
    });
    assert.equal(review.enabled, true);
    assert.equal(canSubmit(review, true), false);
  });

  it('clamps budgets and caps to safe ranges', () => {
    const policy = getAutonomyPolicy({
      budget_day_usd: 100,
      budget_mission_usd: -1,
      budget_vision_usd: 0.5,
      max_daily_submits: 1000,
      max_concurrent_browsers: -3,
      min_score_threshold: 150,
    });
    assert.equal(policy.budgets.dayUsd, 0.03);
    assert.equal(policy.budgets.missionUsd, 0);
    assert.equal(policy.budgets.visionUsd, 0.005);
    assert.equal(policy.maxDailySubmits, 3);
    assert.equal(policy.maxConcurrentBrowsers, 0);
    assert.equal(policy.minScoreThreshold, 100);
  });

  it('pins the reviewed engine order when stored preferences try to reorder it', () => {
    const policy = getAutonomyPolicy({ engine_order: ['skyvern', 'bad-engine', 'playwright', 'stagehand'] });
    assert.deepEqual(effectiveEngineOrder(policy), ['playwright', 'stagehand', 'skyvern']);
  });

  it('falls back to the default engine order when input is invalid', () => {
    const policy = getAutonomyPolicy({ engine_order: ['unknown'] });
    assert.deepEqual(effectiveEngineOrder(policy), DEFAULT_AUTONOMY_POLICY.engineOrder);
  });

  it('filters sources by allow and block lists', () => {
    const policy = getAutonomyPolicy({
      source_allow_list: ['platsbanken', 'adzuna'],
      source_block_list: ['adzuna'],
    });
    assert.equal(isSourceAllowed(policy, 'platsbanken'), true);
    assert.equal(isSourceAllowed(policy, 'adzuna'), false);
    assert.equal(isSourceAllowed(policy, 'linkedin'), false);
  });

  it('allows any source when allow list is empty and not blocked', () => {
    const policy = getAutonomyPolicy({ source_block_list: ['junk-board'] });
    assert.equal(isSourceAllowed(policy, 'platsbanken'), true);
    assert.equal(isSourceAllowed(policy, 'junk-board'), false);
  });

  it('produces a stable hash across equivalent policies', () => {
    const a = getAutonomyPolicy({
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      submit_consent_version: AUTONOMY_POLICY_VERSION,
      auto_submit: true,
    });
    const b = getAutonomyPolicy({
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      submit_consent_version: AUTONOMY_POLICY_VERSION,
      auto_submit: true,
    });
    assert.equal(policyHash(a), policyHash(b));
  });

  it('changes hash when consent changes', () => {
    const consented = getAutonomyPolicy({
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      submit_consent_version: AUTONOMY_POLICY_VERSION,
    });
    const unconsented = getAutonomyPolicy({
      autonomy_policy_version: AUTONOMY_POLICY_VERSION,
      submit_consent_version: '',
    });
    assert.notEqual(policyHash(consented), policyHash(unconsented));
  });
});
