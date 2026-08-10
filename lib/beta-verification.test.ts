/**
 * Nexus beta verification tests
 *
 * These tests verify the core beta requirements as specified in the
 * architecture document. Each test corresponds to a mandatory beta gate.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  MODEL_LOCK,
  validateModel,
  modelForTask,
  checkBudgetExceeded,
  FORBIDDEN_MODEL_PATTERNS,
} from './model-lock';
import {
  deterministicPrepass,
  computeFinalScore,
  classifyQuarantine,
  computeJobContentHash,
  checkEligibility,
} from './job-quality';
import {
  generatePairingCode,
  generateOtp,
  signCorrelation,
  verifyCorrelation,
} from './telegram-pairing';
import {
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
  generateNonce,
  GOOGLE_REDIRECT_URI,
} from './google-oauth';

describe('Model Lock', () => {
  it('allows only DeepSeek V4 Flash for text', () => {
    assert.strictEqual(MODEL_LOCK.TEXT, 'deepseek/deepseek-v4-flash');
    assert.strictEqual(modelForTask('text'), 'deepseek/deepseek-v4-flash');
  });

  it('allows only Qwen VL for vision', () => {
    assert.strictEqual(MODEL_LOCK.VISION, 'qwen/qwen3-vl-8b-instruct');
    assert.strictEqual(modelForTask('vision'), 'qwen/qwen3-vl-8b-instruct');
  });

  it('rejects openrouter/auto', () => {
    assert.throws(() => validateModel('openrouter/auto'));
  });

  it('rejects OpenAI models', () => {
    assert.throws(() => validateModel('openai/gpt-4o'));
  });

  it('rejects Anthropic models', () => {
    assert.throws(() => validateModel('anthropic/claude-sonnet-4-20250514'));
  });

  it('rejects any unknown model', () => {
    assert.throws(() => validateModel('unknown/model'));
  });

  it('accepts the two pinned models', () => {
    assert.strictEqual(validateModel('deepseek/deepseek-v4-flash'), 'deepseek/deepseek-v4-flash');
    assert.strictEqual(validateModel('qwen/qwen3-vl-8b-instruct'), 'qwen/qwen3-vl-8b-instruct');
  });

  it('all forbidden patterns are blocked', () => {
    for (const pattern of FORBIDDEN_MODEL_PATTERNS) {
      assert.throws(() => validateModel(`${pattern}gpt-4`));
    }
  });
});

describe('Budget Caps', () => {
  it('enforces daily cap', () => {
    const result = checkBudgetExceeded({
      spentToday: 0.029,
      spentOnMission: 0,
      requestedUsd: 0.002,
      isVision: false,
    });
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason?.includes('BUDGET_LIMIT'));
  });

  it('enforces mission cap', () => {
    const result = checkBudgetExceeded({
      spentToday: 0,
      spentOnMission: 0.009,
      requestedUsd: 0.002,
      isVision: false,
    });
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason?.includes('BUDGET_LIMIT'));
  });

  it('enforces vision cap', () => {
    const result = checkBudgetExceeded({
      spentToday: 0,
      spentOnMission: 0,
      requestedUsd: 0.006,
      isVision: true,
    });
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason?.includes('BUDGET_LIMIT'));
  });

  it('allows reasonable spend', () => {
    const result = checkBudgetExceeded({
      spentToday: 0.001,
      spentOnMission: 0.001,
      requestedUsd: 0.001,
      isVision: false,
    });
    assert.strictEqual(result.ok, true);
  });
});

describe('Job Quality - Deterministic Prepass', () => {
  it('flags commission funnel patterns', () => {
    const result = deterministicPrepass({
      title: 'Säljare',
      company: 'Test AB',
      description: 'Tjäna 50 000 kr i månaden! Bli din egen chef och jobba hemifrån.',
      url: 'https://example.com/job/1',
    });
    assert.strictEqual(result.stage, 'FAIL');
  });

  it('flags MLM patterns', () => {
    const result = deterministicPrepass({
      title: 'Distributör',
      company: 'MLM Inc',
      description: 'Gå med i vårt team som distributör och tjäna pengar online!',
      url: 'https://example.com/job/2',
    });
    assert.strictEqual(result.stage, 'FAIL');
  });

  it('flags very short descriptions', () => {
    const result = deterministicPrepass({
      title: 'Säljare',
      company: 'Test AB',
      description: 'Kort.',
      url: 'https://example.com/job/3',
    });
    assert.strictEqual(result.stage, 'FAIL');
  });

  it('passes legitimate job postings', () => {
    const result = deterministicPrepass({
      title: 'Butikssäljare',
      company: 'Elgiganten',
      description: 'Vi söker en engagerad butikssäljare till vår butik i Stockholm. Du kommer att arbeta med försäljning av hemelektronik och ge våra kunder bästa möjliga service. Vi erbjuder fast lön, kollektivavtal och goda utvecklingsmöjligheter.',
      url: 'https://example.com/job/4',
    });
    assert.strictEqual(result.stage, 'PASS');
  });

  it('does not block legitimate sales jobs by employer name', () => {
    const result = deterministicPrepass({
      title: 'Säljare elektronik',
      company: 'Power',
      description: 'Power söker en säljare till vår butik i Malmö. Du kommer att arbeta med försäljning och rådgivning inom hemelektronik. Vi erbjuder konkurrenskraftig lön, provision och goda utvecklingsmöjligheter.',
      url: 'https://example.com/job/5',
    });
    assert.strictEqual(result.stage, 'PASS');
  });
});

describe('Job Quality - Scoring', () => {
  it('computes scores correctly', () => {
    const score = computeFinalScore({
      role_match: 25,
      experience_evidence: 20,
      practical_constraints: 18,
      ad_quality: 12,
      conditions_growth: 8,
      evidence: ['Matchar rollen bra', 'Relevant erfarenhet', 'Bra villkor'],
      hard_conflicts: [],
      legitimacy_risk: 'LOW',
      confidence: 0.85,
    });
    assert.strictEqual(score.total, 83);
    assert.strictEqual(score.decision, 'REVIEW'); // 83 < 85 threshold
  });

  it('recommends jobs scoring >= 85 with full evidence', () => {
    const score = computeFinalScore({
      role_match: 28,
      experience_evidence: 23,
      practical_constraints: 18,
      ad_quality: 13,
      conditions_growth: 8,
      evidence: ['E1', 'E2', 'E3', 'E4'],
      hard_conflicts: [],
      legitimacy_risk: 'LOW',
      confidence: 0.9,
    });
    assert.strictEqual(score.total, 90);
    assert.strictEqual(score.decision, 'RECOMMENDED');
  });

  it('quarantines low quality jobs', () => {
    const score = computeFinalScore({
      role_match: 10,
      experience_evidence: 5,
      practical_constraints: 5,
      ad_quality: 5,
      conditions_growth: 5,
      evidence: [],
      hard_conflicts: ['Ingen relevant erfarenhet'],
      legitimacy_risk: 'HIGH',
      confidence: 0.3,
    });
    assert.strictEqual(score.decision, 'QUARANTINE');
  });

  it('quarantines jobs with high legitimacy risk', () => {
    const score = computeFinalScore({
      role_match: 20,
      experience_evidence: 15,
      practical_constraints: 15,
      ad_quality: 10,
      conditions_growth: 5,
      evidence: ['E1', 'E2'],
      hard_conflicts: [],
      legitimacy_risk: 'HIGH',
      confidence: 0.5,
    });
    assert.strictEqual(score.decision, 'QUARANTINE');
  });
});

describe('Content Hash Deduplication', () => {
  it('produces consistent hashes', () => {
    const job1 = { title: 'Säljare', company: 'AB', description: 'Test' };
    const hash1 = computeJobContentHash(job1);
    const hash2 = computeJobContentHash(job1);
    assert.strictEqual(hash1, hash2);
  });

  it('produces different hashes for different jobs', () => {
    const job1 = { title: 'Säljare', company: 'AB', description: 'Test A' };
    const job2 = { title: 'Säljare', company: 'AB', description: 'Test B' };
    assert.notStrictEqual(computeJobContentHash(job1), computeJobContentHash(job2));
  });
});

describe('Telegram Pairing', () => {
  it('generates valid pairing codes', () => {
    const code = generatePairingCode();
    assert.strictEqual(code.length, 8);
    assert.ok(/^[A-Z2-9]+$/.test(code)); // No 0/O/1/I/l
  });

  it('generates valid OTPs', () => {
    const otp = generateOtp();
    assert.strictEqual(otp.length, 6);
    assert.ok(/^[A-Z2-9]+$/.test(otp));
  });

  it('signs and verifies correlations', () => {
    const secret = 'test-secret';
    const data = { userId: 'user-1', profileId: 'profile-1', jobId: 'job-1' };
    const signature = signCorrelation(secret, data);
    assert.ok(verifyCorrelation(secret, data, signature));
  });

  it('rejects tampered correlations', () => {
    const secret = 'test-secret';
    const data = { userId: 'user-1' };
    const signature = signCorrelation(secret, data);
    assert.ok(!verifyCorrelation(secret, { userId: 'user-2' }, signature));
  });
});

describe('Google OAuth PKCE', () => {
  it('uses the canonical Nexus v1 callback by default, never the legacy Gmail callback', () => {
    assert.strictEqual(GOOGLE_REDIRECT_URI, 'http://localhost:3210/api/v1/auth/google/callback');
    assert.ok(!GOOGLE_REDIRECT_URI.endsWith('/api/gmail/callback'));
  });

  it('generates valid code verifier', () => {
    const verifier = generateCodeVerifier();
    assert.ok(verifier.length >= 43);
  });

  it('generates valid code challenge', () => {
    const verifier = generateCodeVerifier();
    const challenge = generateCodeChallenge(verifier);
    assert.ok(challenge.length >= 43);
  });

  it('generates valid state', () => {
    const state = generateState();
    assert.ok(state.length >= 32);
  });

  it('generates valid nonce', () => {
    const nonce = generateNonce();
    assert.ok(nonce.length >= 32);
  });

  it('different state each time', () => {
    const s1 = generateState();
    const s2 = generateState();
    assert.notStrictEqual(s1, s2);
  });
});

describe('Quarantine Classification', () => {
  it('classifies commission-only as SUSPICIOUS', () => {
    const score = computeFinalScore({
      role_match: 10, experience_evidence: 5,
      practical_constraints: 5, ad_quality: 5, conditions_growth: 5,
      evidence: [], hard_conflicts: [],
      legitimacy_risk: 'HIGH', confidence: 0.3,
    });
    const cat = classifyQuarantine(
      { title: 'Säljare', description: 'Endast provision! Tjäna obegränsat!' },
      score,
    );
    assert.strictEqual(cat, 'SUSPICIOUS');
  });

  it('classifies low quality as LOW_QUALITY', () => {
    const score = computeFinalScore({
      role_match: 5, experience_evidence: 5,
      practical_constraints: 5, ad_quality: 5, conditions_growth: 5,
      evidence: [], hard_conflicts: [],
      legitimacy_risk: 'LOW', confidence: 0.3,
    });
    const cat = classifyQuarantine(
      { title: 'Okänd roll', description: 'En kort beskrivning utan detaljer.' },
      score,
    );
    assert.strictEqual(cat, 'LOW_QUALITY');
  });
});

describe('Eligibility and hard constraints', () => {
  it('fails when the job requires a driving license the candidate lacks', async () => {
    const user = {
      preferences_json: JSON.stringify({ locations: ['Stockholm'] }),
      profile_facts_json: JSON.stringify({}),
    } as import('@prisma/client').User;
    const result = await checkEligibility({
      title: 'Chaufför',
      company: 'Åkeri AB',
      description: 'Vi söker en chaufför med B-körkort för körning i Stockholm.',
      location: 'Stockholm',
    }, user);
    assert.strictEqual(result.status, 'FAIL');
    assert.ok(result.missingFacts.includes('driving_license'));
  });

  it('fails when the job location is outside the candidate\s preferred locations', async () => {
    const user = {
      preferences_json: JSON.stringify({ locations: ['Stockholm'] }),
      profile_facts_json: JSON.stringify({}),
    } as import('@prisma/client').User;
    const result = await checkEligibility({
      title: 'Utvecklare',
      company: 'Acme',
      description: 'Vi söker en utvecklare till vårt kontor i Göteborg.',
      location: 'Göteborg',
    }, user);
    assert.strictEqual(result.status, 'FAIL');
    assert.ok(result.conflicts.some((c) => c.includes('Location mismatch')));
  });
});

describe('Job content hash detects materially changed ads', () => {
  it('produces the same hash for identical ads', () => {
    const job = { title: 'Utvecklare', company: 'Acme', description: 'Fullstackutvecklare med fokus på TypeScript.' };
    assert.strictEqual(computeJobContentHash(job), computeJobContentHash({ ...job }));
  });

  it('produces a different hash when the description changes materially', () => {
    const base = { title: 'Utvecklare', company: 'Acme', description: 'Fullstackutvecklare med fokus på TypeScript.' };
    const changed = { ...base, description: 'Vi söker nu en säljare med egen bil, endast provision.' };
    assert.notStrictEqual(computeJobContentHash(base), computeJobContentHash(changed));
  });
});
