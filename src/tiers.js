/**
 * tiers.js
 *
 * Capability tiers are evergreen. Models change every few months; tiers do not.
 * Everything upstream (skills, agent definitions, CLAUDE.md rules) declares a
 * TIER. Only this file knows which model currently backs each tier, so a model
 * deprecation is a one-line change instead of a repo-wide grep.
 */

export const TIER_NAMES = ['scout', 'workhorse', 'complex', 'apex'];

export const TIERS = {
  apex: {
    description: 'Customer-facing copy and emergency technical fallback. Every word a prospect or client reads.',
    model: 'claude-opus-4-1',
    fallbacks: ['claude-sonnet-4-5'],
    // USD per million tokens. Update when pricing changes; nothing else reads raw prices.
    costPerMTok: { input: 15.0, output: 75.0 },
    maxConcurrent: 1,
    defaultMaxTokens: 8192
  },
  complex: {
    description: 'Cascade risk, architecture, deep reasoning. Multi-file refactors, migrations, deploys, billing.',
    model: 'claude-sonnet-4-5',
    fallbacks: ['claude-opus-4-1'],
    costPerMTok: { input: 3.0, output: 15.0 },
    maxConcurrent: 2,
    defaultMaxTokens: 8192
  },
  workhorse: {
    description: 'Orchestration, routine builds, CRUD, scripts. The default lane.',
    model: 'claude-sonnet-4-5',
    fallbacks: ['claude-haiku-4-5'],
    costPerMTok: { input: 3.0, output: 15.0 },
    maxConcurrent: 3,
    defaultMaxTokens: 4096
  },
  scout: {
    description: 'Single-question lookups, grep, existence checks, verification. Fan out 3-5, reduce upstream.',
    model: 'claude-haiku-4-5',
    fallbacks: ['claude-sonnet-4-5'],
    costPerMTok: { input: 0.8, output: 4.0 },
    maxConcurrent: 5,
    defaultMaxTokens: 2048
  }
};

/**
 * Escalation ladder. When a tier fails its retry budget, work moves one rung
 * up. Apex is the ceiling: if apex fails, the orchestrator stops and reports
 * instead of looping.
 */
export const ESCALATION_CHAIN = {
  scout: 'workhorse',
  workhorse: 'complex',
  complex: 'apex',
  apex: null
};

/**
 * Resolve a tier to a live model ID, walking the fallback chain.
 * `available` is the model list the runtime reports at session start.
 * Passing no list means "trust the config" (useful in tests).
 */
export function resolveModel(tier, available = null) {
  const config = TIERS[tier];
  if (!config) throw new Error(`Unknown tier: ${tier}`);
  if (!available) return config.model;

  const chain = [config.model, ...config.fallbacks];
  for (const model of chain) {
    if (available.includes(model)) return model;
  }
  throw new Error(
    `No available model for tier "${tier}". Chain exhausted: ${chain.join(' -> ')}`
  );
}

/**
 * Blended cost per million tokens, assuming a typical 3:1 input:output mix.
 * Used for quick tier comparisons, not billing.
 */
export function blendedCost(tier) {
  const { input, output } = TIERS[tier].costPerMTok;
  return (3 * input + output) / 4;
}

/**
 * How many times cheaper tierB is than tierA on blended cost.
 * blendedCost('apex') / blendedCost('scout') is roughly 19x on input-heavy
 * work and worse on output-heavy work. Five parallel scouts still cost less
 * than one apex investigation. That asymmetry is the whole point.
 */
export function costRatio(tierA, tierB) {
  return blendedCost(tierA) / blendedCost(tierB);
}

/**
 * Exact cost in USD for a completed call.
 */
export function callCost(tier, inputTokens, outputTokens) {
  const { input, output } = TIERS[tier].costPerMTok;
  return (inputTokens / 1_000_000) * input + (outputTokens / 1_000_000) * output;
}
