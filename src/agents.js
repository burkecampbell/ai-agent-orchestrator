/**
 * agents.js
 *
 * Spawning discipline. Two decisions get made here and nowhere else:
 * fork vs fresh, and how wide to fan out. Both have failure modes that
 * only show up in production: fresh agents that needed upstream context
 * produce generic output; unbounded fan-out trips rate limits and floods
 * the orchestrator with more raw output than it saved.
 */

import { TIERS, resolveModel } from './tiers.js';

export class AgentError extends Error {
  constructor(message, { agentId, tier, cause = null } = {}) {
    super(message);
    this.name = 'AgentError';
    this.agentId = agentId;
    this.tier = tier;
    this.cause = cause;
  }
}

let spawnCounter = 0;
const nextAgentId = (tier) => `${tier}-${++spawnCounter}-${Date.now().toString(36)}`;

/**
 * Fork vs fresh is a decision, not a default.
 *
 * FORK when the agent inherits value from the parent conversation:
 * voice calibration already done, decisions made upstream, shared prompt
 * cache on a large context. A blank agent asked to "write in our voice"
 * produces generic text every time.
 *
 * FRESH when isolation IS the value: independent verification, wide
 * parallel lookups, anything where parent context would bias the answer
 * or where the parent context is just dead weight on the bill.
 */
export function shouldFork(task) {
  if (task.needsVoice) return true;          // copy, tone, style continuity
  if (task.needsSessionContext) return true; // builds on decisions made this session
  if (task.independentVerification) return false; // parent context would bias it
  if (task.classification === 'investigative') return false; // scouts are always fresh
  return false;
}

/**
 * Build a spawn job. `spawn` itself is injected by the caller: in practice
 * a Claude Agent SDK query(), a Claude Code Task tool call, or an MCP tool.
 */
export function buildJob(task, tier, { availableModels = null } = {}) {
  const config = TIERS[tier];
  return {
    agentId: nextAgentId(tier),
    tier,
    model: resolveModel(tier, availableModels),
    prompt: task.prompt ?? task.description,
    maxTokens: task.maxTokens ?? config.defaultMaxTokens,
    fork: shouldFork(task)
  };
}

/**
 * Run one agent with error normalization. A spawn that throws, times out,
 * or returns nothing becomes an AgentError the orchestrator can act on
 * (retry, escalate, or surface). Raw exceptions never leak upstream.
 */
export async function runAgent(spawn, job, { timeoutMs = 300_000 } = {}) {
  let timer;
  try {
    const result = await Promise.race([
      spawn(job),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      })
    ]);
    if (!result || result.output === undefined) {
      throw new Error('Agent returned no output');
    }
    return { ...result, agentId: job.agentId, tier: job.tier, ok: true };
  } catch (cause) {
    throw new AgentError(`Agent ${job.agentId} failed: ${cause.message}`, {
      agentId: job.agentId,
      tier: job.tier,
      cause
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parallel scout fan-out. One question per scout, hard cap on concurrency
 * (default 5, from the tier config). Questions beyond the cap queue and
 * fill slots as they free up. Failures do not sink the batch: the caller
 * gets every success plus a failure list, and decides whether partial
 * coverage is enough or the gaps re-run.
 */
export async function fanOut(spawn, questions, {
  tier = 'scout',
  availableModels = null,
  maxConcurrent = null,
  timeoutMs = 120_000
} = {}) {
  const cap = maxConcurrent ?? TIERS[tier].maxConcurrent;
  const jobs = questions.map((q) =>
    buildJob({ prompt: q, classification: 'investigative' }, tier, { availableModels })
  );

  const results = [];
  const failures = [];
  let cursor = 0;

  async function worker() {
    while (cursor < jobs.length) {
      const index = cursor++;
      const job = jobs[index];
      try {
        const result = await runAgent(spawn, job, { timeoutMs });
        results.push({ index, question: questions[index], ...result });
      } catch (err) {
        failures.push({ index, question: questions[index], error: err });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(cap, jobs.length) }, worker));

  results.sort((a, b) => a.index - b.index);
  return { results, failures, coverage: results.length / questions.length };
}

/**
 * Reduce fan-out results in the orchestrator. The scouts' raw output dies
 * here; only the synthesis travels upstream. Default reducer produces a
 * compact question->answer map, which is usually all the parent needs.
 */
export function reduceResults({ results, failures }, reducer = null) {
  if (reducer) return reducer(results, failures);
  return {
    answers: Object.fromEntries(results.map((r) => [r.question, r.output])),
    unanswered: failures.map((f) => f.question),
    complete: failures.length === 0
  };
}

/**
 * Re-run only the gaps from a partial fan-out, once. If a question fails
 * twice at scout tier, it is not a scout question: hand it upstream instead
 * of looping.
 */
export async function fillGaps(spawn, fanOutResult, options = {}) {
  if (fanOutResult.failures.length === 0) return fanOutResult;
  const retry = await fanOut(spawn, fanOutResult.failures.map((f) => f.question), options);
  return {
    results: [...fanOutResult.results, ...retry.results],
    failures: retry.failures,
    coverage:
      (fanOutResult.results.length + retry.results.length) /
      (fanOutResult.results.length + fanOutResult.failures.length)
  };
}
