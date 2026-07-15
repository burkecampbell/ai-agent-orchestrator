/**
 * token-tracker.js
 *
 * Token spend is invisible until it isn't. Sessions die at their limits
 * mid-task unless spend is tracked per call, per tier, per session, with
 * alerts that fire BEFORE the wall. Nothing here is an estimate: every
 * record carries exact token counts from a completed call.
 */

import { TIERS, TIER_NAMES, callCost, blendedCost } from './tiers.js';

const DEFAULT_ALERT_THRESHOLDS = [0.5, 0.8, 0.95];

export class TokenTracker {
  /**
   * @param {object} opts
   * @param {number} [opts.sessionBudgetUSD] Hard session budget. Omit for tracking-only mode.
   * @param {number[]} [opts.alertThresholds] Fractions of budget that trigger one alert each.
   * @param {(alert: object) => void} [opts.onAlert] Alert sink. Defaults to console.warn.
   */
  constructor({ sessionBudgetUSD = null, alertThresholds = DEFAULT_ALERT_THRESHOLDS, onAlert = null } = {}) {
    this.sessionBudgetUSD = sessionBudgetUSD;
    this.alertThresholds = [...alertThresholds].sort((a, b) => a - b);
    this.onAlert = onAlert ?? ((alert) => console.warn(`[token-tracker] ${alert.message}`));
    this.records = [];
    this.firedThresholds = new Set();
    this.startedAt = Date.now();
  }

  /**
   * Record a completed agent call. Returns the record with its exact cost.
   */
  record({ agentId, tier, inputTokens, outputTokens, task = null }) {
    if (!TIERS[tier]) throw new Error(`Unknown tier: ${tier}`);
    const entry = {
      agentId,
      tier,
      task,
      inputTokens,
      outputTokens,
      costUSD: callCost(tier, inputTokens, outputTokens),
      at: Date.now()
    };
    this.records.push(entry);
    this.checkBudget();
    return entry;
  }

  sessionCostUSD() {
    return this.records.reduce((sum, r) => sum + r.costUSD, 0);
  }

  sessionTokens() {
    return this.records.reduce(
      (acc, r) => ({ input: acc.input + r.inputTokens, output: acc.output + r.outputTokens }),
      { input: 0, output: 0 }
    );
  }

  /**
   * Spend broken down by tier. The shape of this table tells you whether the
   * session is disciplined: a healthy session is scout-heavy on call count
   * and workhorse-heavy on cost, with apex a thin, deliberate slice.
   */
  byTier() {
    const table = {};
    for (const tier of TIER_NAMES) {
      const rows = this.records.filter((r) => r.tier === tier);
      table[tier] = {
        calls: rows.length,
        inputTokens: rows.reduce((s, r) => s + r.inputTokens, 0),
        outputTokens: rows.reduce((s, r) => s + r.outputTokens, 0),
        costUSD: rows.reduce((s, r) => s + r.costUSD, 0)
      };
    }
    return table;
  }

  byAgent() {
    const table = {};
    for (const r of this.records) {
      table[r.agentId] ??= { tier: r.tier, calls: 0, costUSD: 0 };
      table[r.agentId].calls += 1;
      table[r.agentId].costUSD += r.costUSD;
    }
    return table;
  }

  remainingBudgetUSD() {
    if (this.sessionBudgetUSD === null) return Infinity;
    return this.sessionBudgetUSD - this.sessionCostUSD();
  }

  checkBudget() {
    if (this.sessionBudgetUSD === null) return;
    const spent = this.sessionCostUSD();
    const fraction = spent / this.sessionBudgetUSD;
    for (const threshold of this.alertThresholds) {
      if (fraction >= threshold && !this.firedThresholds.has(threshold)) {
        this.firedThresholds.add(threshold);
        this.onAlert({
          threshold,
          spentUSD: spent,
          budgetUSD: this.sessionBudgetUSD,
          message:
            `${Math.round(threshold * 100)}% of session budget consumed ` +
            `($${spent.toFixed(4)} of $${this.sessionBudgetUSD.toFixed(2)}). ` +
            (threshold >= 0.8
              ? 'Good stopping point: write PICKUP.md and hand off, or compact now.'
              : 'On pace. Keep heavy work in forks.')
        });
      }
    }
  }

  /**
   * The number behind the core routing rule. With current pricing, five
   * parallel scout calls cost roughly a quarter of one apex investigation
   * of the same total size, and they run in wall-clock parallel:
   *
   *   apex blended  ~$30.00 / MTok
   *   scout blended  ~$1.60 / MTok  ->  5 scouts ~ $8.00 / MTok equivalent
   *
   * When someone asks why the grep goes to a scout, show them this.
   */
  static compareStrategies({ questionCount = 5, tokensPerQuestion = 40_000 } = {}) {
    const mTok = (questionCount * tokensPerQuestion) / 1_000_000;
    const scoutCost = mTok * blendedCost('scout');
    const apexSolo = mTok * blendedCost('apex');
    return {
      questionCount,
      tokensPerQuestion,
      scoutFanOutUSD: Number(scoutCost.toFixed(4)),
      apexInvestigationUSD: Number(apexSolo.toFixed(4)),
      savingsMultiple: Number((apexSolo / scoutCost).toFixed(1)),
      verdict:
        `${questionCount} parallel scouts: $${scoutCost.toFixed(4)}. ` +
        `One apex investigation covering the same ground: $${apexSolo.toFixed(4)}. ` +
        `Fan out and reduce.`
    };
  }

  report() {
    const tokens = this.sessionTokens();
    return {
      elapsedMinutes: Number(((Date.now() - this.startedAt) / 60_000).toFixed(1)),
      totalCalls: this.records.length,
      totalTokens: tokens,
      sessionCostUSD: Number(this.sessionCostUSD().toFixed(4)),
      budgetUSD: this.sessionBudgetUSD,
      remainingUSD: this.sessionBudgetUSD === null ? null : Number(this.remainingBudgetUSD().toFixed(4)),
      byTier: this.byTier(),
      byAgent: this.byAgent()
    };
  }
}
