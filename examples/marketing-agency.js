/**
 * marketing-agency.js
 *
 * A full agency morning through the framework, offline. The spawn function
 * is a mock so the routing, gating, and cost math are readable without an
 * API key. Swap `mockSpawn` for a real Agent SDK bridge and nothing else
 * changes; that is the point.
 *
 * The morning:
 *   1. Call list      -> scout fan-out against the CRM, reduced here
 *   2. Competitive audit -> complex-tier worker, typed contract
 *   3. Cold email     -> apex-tier writer, then the governance gauntlet
 *   4. Pipeline sync  -> trivial, workhorse lane, no ceremony
 */

import { Orchestrator, contract } from '../src/orchestrator.js';
import {
  ClientRosterGate,
  DispositionLedger,
  GovernanceViolation,
  makeClaim,
  assertAllVerified
} from '../src/governance.js';
import { TokenTracker } from '../src/token-tracker.js';

/* ------------------------------------------------------------------ *
 * Mock agent runtime. Realistic token counts per tier; canned answers
 * keyed off the prompt so the flow reads like a real morning.
 * ------------------------------------------------------------------ */

const CRM = {
  'ridgeline-hvac.com':   { stage: 'discovery-booked', lastActivity: '2026-07-13', owner: 'sales' },
  'summitairco.com':      { stage: 'proposal-sent',    lastActivity: '2026-07-10', owner: 'sales' },
  'coolbreezeservice.com':{ stage: 'new-lead',         lastActivity: '2026-07-14', owner: 'unassigned' },
  'valleycomfort.net':    { stage: 'callback-august',  lastActivity: '2026-06-30', owner: 'sales' },
  'apexclimatepros.com':  { stage: 'new-lead',         lastActivity: '2026-07-15', owner: 'unassigned' }
};

async function mockSpawn(job) {
  await new Promise((r) => setTimeout(r, 30)); // simulated latency

  if (job.tier === 'scout') {
    const domain = Object.keys(CRM).find((d) => job.prompt.includes(d));
    const row = CRM[domain];
    return {
      output: row ? `${domain}: stage=${row.stage}, last activity ${row.lastActivity}` : 'No CRM record found',
      inputTokens: 900,
      outputTokens: 120
    };
  }

  if (job.tier === 'complex') {
    return {
      output: 'Audit complete. Two material gaps found on the prospect site.',
      structured: {
        findings: [
          'No conversion tracking: forms submit with no analytics event fired',
          'Google Business Profile shows 4 reviews in 90 days; top local competitor shows 61'
        ],
        trackingInstalled: false,
        evidence: [
          'Rendered page network log: zero analytics/pixel requests after full JS execution',
          'GBP review timestamps pulled 2026-07-15'
        ]
      },
      inputTokens: 14_000,
      outputTokens: 2_200
    };
  }

  if (job.tier === 'apex') {
    return {
      output: [
        'Subject: The 61-review gap on your street',
        '',
        'Hi Dana,',
        '',
        'I was looking at HVAC companies in your metro and noticed something specific:',
        'your top local competitor added 61 Google reviews in the last 90 days. Cool Breeze added 4.',
        'Review velocity is the single biggest local-ranking lever right now, and it is fixable in a month.',
        '',
        'Also worth knowing: your contact form currently fires no tracking event, so whatever',
        'you spend on ads, you cannot see which dollar produced which call.',
        '',
        'If either of those is worth 15 minutes, I will walk you through exactly what we found. No deck.',
        '',
        'Burke'
      ].join('\n'),
      structured: { audience: 'prospect', claims: 3 },
      inputTokens: 6_500,
      outputTokens: 480
    };
  }

  // workhorse
  return {
    output: 'Pipeline sync complete: 2 new leads pushed to CRM, 5 stage timestamps refreshed.',
    inputTokens: 3_000,
    outputTokens: 350
  };
}

/* ------------------------------------------------------------------ *
 * Governance setup. The roster and ledger load BEFORE any outbound
 * work starts. No roster, no outbound: the gate fails closed.
 * ------------------------------------------------------------------ */

const roster = new ClientRosterGate([
  { name: 'Summit Air Co',    email: 'ops@summitairco.com',   domain: 'summitairco.com',   status: 'active' },
  { name: 'Valley Comfort',   email: 'amy@valleycomfort.net', domain: 'valleycomfort.net', status: 'active' },
  { name: 'Northwind Mech',   email: 'don@northwindmech.com', domain: 'northwindmech.com', status: 'churned-2026-05' }
]);

const dispositions = new DispositionLedger();
dispositions.record({ email: 'owner@apexclimatepros.com' }, 'do-not-contact', {
  reason: 'Asked to be removed on 2026-06-18 call',
  by: 'operator'
});

/* ------------------------------------------------------------------ *
 * The morning
 * ------------------------------------------------------------------ */

const orc = new Orchestrator({ spawn: mockSpawn, sessionBudgetUSD: 2.0 });

console.log('=== 1. Morning call list: scout fan-out ===\n');

const callList = await orc.run({
  description: 'CRM status for the 5 priority domains',
  questions: Object.keys(CRM).map((d) => `Current pipeline stage and last activity for ${d}?`)
});
for (const [q, a] of Object.entries(callList.answers)) console.log(`  ${a}`);
console.log(`  Coverage: ${Math.round(callList.coverage * 100)}%\n`);

console.log('=== 2. Competitive audit: complex-tier worker, typed contract ===\n');

const audit = await orc.run({
  description: 'Competitive audit: coolbreezeservice.com vs local market',
  fileCount: 0,
  cascadeRisk: true,
  contract: contract('site-audit', {
    findings: 'array',
    trackingInstalled: 'boolean',
    evidence: 'array'
  })
});
audit.structured.findings.forEach((f) => console.log(`  Finding: ${f}`));
console.log(`  Contract satisfied on ${audit.tier} tier, attempt ${audit.attempts}\n`);

console.log('=== 3. Cold email: apex writer, then the governance gauntlet ===\n');

const target = { name: 'Dana', email: 'dana@coolbreezeservice.com', domain: 'coolbreezeservice.com' };

// Gate 1 and 2 run BEFORE spending apex tokens. Never draft what cannot send.
roster.assertNotClient(target);
dispositions.assertContactable(target);

// Gate 3: every factual assertion in the email carries its evidence.
assertAllVerified([
  makeClaim('Competitor added 61 reviews in 90 days; prospect added 4', {
    evidence: audit.structured.findings[1],
    checkedAgainst: 'Google Business Profile, pulled 2026-07-15',
    by: audit.agentId
  }),
  makeClaim('Contact form fires no tracking event', {
    evidence: audit.structured.evidence[0],
    checkedAgainst: 'Rendered-page network log',
    by: audit.agentId
  })
]);

const email = await orc.run({
  description: 'Cold email to Cool Breeze Service, review-velocity angle',
  customerFacing: true,
  needsVoice: true // forked, not fresh: a blank agent produces generic copy
});
console.log(email.output.split('\n').map((l) => `  ${l}`).join('\n'), '\n');

// Demonstrate the gates doing their job on contacts that must NOT go out:
for (const blocked of [
  { name: 'Summit Air Co', email: 'ops@summitairco.com' },        // existing client
  { name: 'Apex Climate', email: 'owner@apexclimatepros.com' }    // final disposition
]) {
  try {
    roster.assertNotClient(blocked);
    dispositions.assertContactable(blocked);
  } catch (err) {
    if (!(err instanceof GovernanceViolation)) throw err;
    console.log(`  GATE [${err.gate}]: ${err.message}`);
  }
}

console.log('\n=== 4. Pipeline sync: trivial, workhorse lane ===\n');

const sync = await orc.run({ description: 'Sync overnight form fills into the CRM pipeline' });
console.log(`  ${sync.output}\n`);

console.log('=== Session economics ===\n');

const report = orc.report();
console.log(`  Total cost: $${report.sessionCostUSD} of $${report.budgetUSD} budget (${report.totalCalls} calls)`);
for (const [tier, row] of Object.entries(report.byTier)) {
  if (row.calls === 0) continue;
  console.log(`  ${tier.padEnd(9)} ${String(row.calls).padStart(2)} calls  $${row.costUSD.toFixed(4)}`);
}

const strategy = TokenTracker.compareStrategies({ questionCount: 5, tokensPerQuestion: 40_000 });
console.log(`\n  ${strategy.verdict}`);
console.log(`  Savings multiple: ${strategy.savingsMultiple}x. Fan out and reduce.`);
