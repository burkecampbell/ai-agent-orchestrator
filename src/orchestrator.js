/**
 * orchestrator.js
 *
 * The main loop: classify, route, spawn, validate, escalate, track.
 * The orchestrator delegates; it does not grind. Its own context holds
 * classifications, delegation calls, and reduced results. Raw agent
 * output dies at the contract boundary.
 */

import { ESCALATION_CHAIN } from './tiers.js';
import { buildJob, runAgent, fanOut, reduceResults, fillGaps, AgentError } from './agents.js';
import { TokenTracker } from './token-tracker.js';

/* ------------------------------------------------------------------ *
 * Classification
 * ------------------------------------------------------------------ */

export const CLASSIFICATIONS = ['trivial', 'complex', 'investigative', 'customer-copy'];

const TIER_FOR_CLASSIFICATION = {
  trivial: 'workhorse',       // executed in-lane, no spawn needed
  complex: 'complex',
  investigative: 'scout',
  'customer-copy': 'apex'
};

/**
 * Classify a task from explicit signals. Deliberately dumb: classification
 * should be decidable from facts about the task (file count, audience,
 * question shape), not from a model's mood. If the signals are ambiguous,
 * the task description is underspecified; fix the task, not the classifier.
 */
export function classifyTask(task) {
  if (task.customerFacing) {
    return { classification: 'customer-copy', reason: 'Words a prospect or client will read. Apex, always.' };
  }
  if (Array.isArray(task.questions) && task.questions.length > 0) {
    return {
      classification: 'investigative',
      reason: `${task.questions.length} independent questions. Scout fan-out, reduce here.`
    };
  }
  if (task.cascadeRisk || (task.fileCount ?? 0) >= 3 || task.novelArchitecture || task.deploy) {
    return {
      classification: 'complex',
      reason: 'Cascade risk / 3+ files / architecture / deploy. Complex-tier worker, narrow scope.'
    };
  }
  return { classification: 'trivial', reason: 'Single-lane routine work. Execute directly.' };
}

/* ------------------------------------------------------------------ *
 * Typed completion contracts
 * ------------------------------------------------------------------ */

/**
 * A contract defines the shape of "done." The orchestrator validates the
 * agent's structured result against it; an agent saying "complete" is not
 * evidence. Schema values: 'string' | 'number' | 'boolean' | 'array' | 'object'.
 */
export function contract(name, schema, { require = Object.keys(schema) } = {}) {
  return {
    name,
    schema,
    validate(result) {
      const errors = [];
      if (result === null || typeof result !== 'object') {
        return { valid: false, errors: [`Result is not an object (got ${typeof result})`] };
      }
      for (const field of require) {
        const expected = schema[field];
        const value = result[field];
        if (value === undefined || value === null) {
          errors.push(`Missing required field "${field}"`);
          continue;
        }
        const actual = Array.isArray(value) ? 'array' : typeof value;
        if (actual !== expected) {
          errors.push(`Field "${field}": expected ${expected}, got ${actual}`);
        }
        if (expected === 'array' && Array.isArray(value) && value.length === 0 && field === 'evidence') {
          errors.push('Empty evidence array. A finding without evidence is a draft.');
        }
      }
      return { valid: errors.length === 0, errors };
    }
  };
}

export class ContractViolation extends Error {
  constructor(contractName, errors, { agentId, tier } = {}) {
    super(`Contract "${contractName}" violated by ${agentId} (${tier}): ${errors.join('; ')}`);
    this.name = 'ContractViolation';
    this.errors = errors;
    this.agentId = agentId;
    this.tier = tier;
  }
}

/* ------------------------------------------------------------------ *
 * Orchestrator
 * ------------------------------------------------------------------ */

export class Orchestrator {
  /**
   * @param {object} opts
   * @param {(job) => Promise<{output, structured?, inputTokens, outputTokens}>} opts.spawn
   *   Bridge to the agent runtime (Agent SDK query, Claude Code Task tool, MCP).
   * @param {string[]} [opts.availableModels] Runtime's model list at session start.
   * @param {number} [opts.sessionBudgetUSD]
   * @param {(event) => void} [opts.log]
   */
  constructor({ spawn, availableModels = null, sessionBudgetUSD = null, log = null }) {
    if (typeof spawn !== 'function') throw new Error('Orchestrator requires a spawn function');
    this.spawn = spawn;
    this.availableModels = availableModels;
    this.tracker = new TokenTracker({ sessionBudgetUSD });
    this.log = log ?? ((e) => console.log(`[orchestrator] ${e.event}: ${e.detail}`));
    this.retriesPerTier = 1;
  }

  /**
   * Run one task through the full lifecycle. Returns a typed envelope,
   * never raw agent output without provenance.
   */
  async run(task) {
    const { classification, reason } = task.classification
      ? { classification: task.classification, reason: 'Caller-declared.' }
      : classifyTask(task);

    this.log({ event: 'classify', detail: `"${task.description}" -> ${classification}. ${reason}` });

    if (classification === 'investigative') return this.#runInvestigation(task);
    if (classification === 'trivial') return this.#runDirect(task);
    return this.#runDelegated(task, TIER_FOR_CLASSIFICATION[classification]);
  }

  /**
   * Trivial work executes in the orchestrator's own lane (workhorse).
   * Still spawned through the same bridge so cost is still tracked;
   * "direct" means no contract ceremony and no escalation ladder.
   */
  async #runDirect(task) {
    const job = buildJob(task, 'workhorse', { availableModels: this.availableModels });
    const result = await runAgent(this.spawn, job);
    this.tracker.record({
      agentId: job.agentId, tier: 'workhorse',
      inputTokens: result.inputTokens, outputTokens: result.outputTokens,
      task: task.description
    });
    return { classification: 'trivial', tier: 'workhorse', output: result.output, agentId: job.agentId };
  }

  /**
   * Scout fan-out with a single gap-fill pass, reduced in the orchestrator.
   * Questions that fail twice at scout tier are surfaced, not looped:
   * a question a scout cannot answer twice is not a scout question.
   */
  async #runInvestigation(task) {
    const trackedSpawn = this.#trackedSpawn(task.description);
    let batch = await fanOut(trackedSpawn, task.questions, {
      availableModels: this.availableModels
    });
    if (batch.failures.length > 0) {
      this.log({ event: 'gap-fill', detail: `${batch.failures.length} scouts failed; one retry pass.` });
      batch = await fillGaps(trackedSpawn, batch, { availableModels: this.availableModels });
    }
    const reduced = reduceResults(batch, task.reducer);
    return {
      classification: 'investigative',
      tier: 'scout',
      coverage: batch.coverage,
      ...reduced
    };
  }

  /**
   * Delegated work (complex or customer-copy): contract-validated, with
   * retry at tier, then escalation one rung up. Apex is the ceiling; an
   * apex failure halts and reports instead of burning budget on loops.
   */
  async #runDelegated(task, startTier) {
    let tier = startTier;
    const attempts = [];

    while (tier) {
      for (let attempt = 0; attempt <= this.retriesPerTier; attempt++) {
        const job = buildJob(task, tier, { availableModels: this.availableModels });
        try {
          const result = await runAgent(this.spawn, job);
          this.tracker.record({
            agentId: job.agentId, tier,
            inputTokens: result.inputTokens, outputTokens: result.outputTokens,
            task: task.description
          });

          if (task.contract) {
            const check = task.contract.validate(result.structured ?? {});
            if (!check.valid) {
              throw new ContractViolation(task.contract.name, check.errors, { agentId: job.agentId, tier });
            }
          }

          return {
            classification: task.customerFacing ? 'customer-copy' : 'complex',
            tier,
            agentId: job.agentId,
            output: result.output,
            structured: result.structured ?? null,
            attempts: attempts.length + attempt + 1,
            escalated: tier !== startTier
          };
        } catch (err) {
          if (!(err instanceof AgentError) && !(err instanceof ContractViolation)) throw err;
          attempts.push({ tier, attempt, error: err.message });
          this.log({ event: 'attempt-failed', detail: `${tier} attempt ${attempt + 1}: ${err.message}` });
        }
      }
      const next = ESCALATION_CHAIN[tier];
      if (next) this.log({ event: 'escalate', detail: `${tier} exhausted -> ${next}` });
      tier = next;
    }

    // Apex failed. Stop and report; looping past the ceiling only burns budget.
    const summary = attempts.map((a) => `[${a.tier}#${a.attempt + 1}] ${a.error}`).join(' | ');
    throw new Error(`Escalation ladder exhausted for "${task.description}". Attempts: ${summary}`);
  }

  /** Wrap spawn so fan-out calls land in the tracker too. */
  #trackedSpawn(taskDescription) {
    return async (job) => {
      const result = await this.spawn(job);
      this.tracker.record({
        agentId: job.agentId, tier: job.tier,
        inputTokens: result.inputTokens, outputTokens: result.outputTokens,
        task: taskDescription
      });
      return result;
    };
  }

  report() {
    return this.tracker.report();
  }
}
