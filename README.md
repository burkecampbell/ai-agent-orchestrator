# ai-agent-orchestrator

Production orchestration framework for Claude Code agents. Tiered model routing, parallel scout fan-out, hard governance gates, and token economy tracking. Extracted from a system that runs a real business: live CRM, live clients, live outbound, real money on the line every session.

This is not a tutorial repo. Every pattern here exists because its absence cost something: a burned session limit, a contact who should never have been emailed, a claim shipped before it was verified.

## What This Is

Claude Code is an orchestration surface, not a chat window. The main session should hold four things: the operator's words, task classifications, delegation calls, and reduced results. Everything else, file reads, build logs, wide greps, deploy output, belongs to a subagent whose context dies when the task does.

This framework encodes that discipline as code:

- **`src/tiers.js`** declares capability tiers (Apex, Complex, Workhorse, Scout) and maps them to live model IDs in exactly one place. Skills, agent definitions, and [CLAUDE.md](./CLAUDE.md) rules declare tiers, never model names. A model deprecation is a one-line change.
- **`src/orchestrator.js`** classifies tasks, routes them to the correct tier, enforces typed completion contracts, and escalates up the tier ladder on failure.
- **`src/agents.js`** handles spawning: fork vs fresh agent selection, parallel scout fan-out capped at 5 concurrent, and result reduction.
- **`src/governance.js`** is the layer that keeps automation from destroying trust: client roster gates, final dispositions, verify-before-claiming.
- **`src/token-tracker.js`** makes token spend visible per agent, per tier, per session, with budget alerts before the session limit ambushes you.

The framework is transport-agnostic. You inject a `spawn` function, which in practice is the [Claude Agent SDK](https://docs.anthropic.com/en/api/agent-sdk/overview) `query()` call, a Claude Code `Task` tool invocation, or an MCP tool that fronts your agent runtime. The orchestration logic does not care which.

## Architecture

```mermaid
flowchart TD
    OP[Operator] --> ORC["Orchestrator session<br/>(Workhorse tier)"]
    ORC --> CLS{Classify task}

    CLS -->|trivial / routine| DIR[Execute directly<br/>in session]
    CLS -->|complex / cascade risk| CPX["Complex-tier worker<br/>(fresh agent, narrow scope)"]
    CLS -->|customer copy| APX["Apex-tier writer<br/>(forked agent, carries voice)"]
    CLS -->|investigative| FAN[Scout fan-out<br/>max 5 concurrent]

    FAN --> S1[Scout 1]
    FAN --> S2[Scout 2]
    FAN --> S3[Scout 3]
    FAN --> S4[Scout 4]
    FAN --> S5[Scout 5]
    S1 & S2 & S3 & S4 & S5 --> RED[Reduce in orchestrator]

    APX --> GOV{{Governance gates}}
    GOV -->|roster gate| G1[Not an existing client?]
    GOV -->|disposition ledger| G2[No final negative disposition?]
    GOV -->|verify-before-claiming| G3[Every claim carries evidence?]
    G1 & G2 & G3 -->|all pass| OUT[Outbound action]
    GOV -->|any gate fails| HALT[Hard stop, report to operator]

    CPX --> CON[Typed completion contract]
    CON -->|invalid| ESC[Retry, then escalate<br/>one tier up]
    CON -->|valid| RED

    RED --> TT[(Token tracker)]
    DIR --> TT
    TT -->|budget alert| OP
```

Three structural decisions worth calling out:

1. **Governance sits between the writer and the send button, not inside the prompt.** Prompts drift. Gates do not. An Apex-tier agent can draft the best cold email of its life and the roster gate will still kill it if the recipient is an existing client.
2. **Contracts are validated by the orchestrator, not self-reported by the agent.** An agent saying "done" is not evidence. The completion contract defines the shape of done, and the orchestrator checks it.
3. **Escalation is a ladder, not a loop.** Scout fails to Workhorse, Workhorse to Complex, Complex to Apex. Apex is the ceiling: if Apex fails, the orchestrator stops and reports instead of burning budget on retries.

## Tier System

Capability tiers are evergreen. Models change every few months; tiers do not.

| Tier | Purpose | When to use |
|------|---------|-------------|
| **Apex** | Customer-facing copy, emergency technical fallback | ALL words that touch prospects or clients. Last resort when Complex tier fails on technical work. |
| **Complex** | Cascade risk, architecture, deep reasoning | 3+ files, deploys, billing, migrations, novel architecture, multi-file refactors |
| **Workhorse** | Orchestration, routine builds, CRUD | The orchestrator's own lane. Dashboards, API work, scripts, agentic workflows |
| **Scout** | Parallel lookups, grep, verify | Single-question tasks. Fan out 3 to 5, reduce in the orchestrator |

Two rules that get violated constantly in undisciplined systems, enforced here in code:

- **Do not solo complex work.** If a task touches 3+ files or could cascade, it goes to a Complex-tier worker with a narrow scope. The orchestrator delegates; it does not grind.
- **Do not run Complex tier where Scout tier suffices.** A file existence check on Complex tier is a 19x cost overpayment for zero quality gain. `classifyTask()` in `src/orchestrator.js` makes this routing decision explicit and loggable.

Apex has exactly two lanes: (a) customer-facing copy, always, and (b) technical last resort, only after Complex tier has failed or the operator explicitly requests it. Do not economize on the words that book appointments, and do not spend Apex tokens on CRUD.

## How It Works

```js
import { Orchestrator, contract } from './src/orchestrator.js';

const orc = new Orchestrator({
  spawn: mySpawnFn,          // your bridge to the Agent SDK / Claude Code Task tool
  availableModels: models,   // what the runtime reports at session start
  sessionBudgetUSD: 5.0
});

// Investigative work fans out to scouts and reduces in the orchestrator.
const statuses = await orc.run({
  description: 'Check CRM status for 5 priority contacts',
  questions: [
    'Last activity date for contact A?',
    'Open pipeline stage for contact B?',
    // ... one question per scout, never a multi-part investigation
  ],
  contract: contract('crm-status', { contactId: 'string', stage: 'string', lastActivity: 'string' })
});

// Cascade-risk work gets a Complex-tier worker and a typed contract.
const audit = await orc.run({
  description: 'Competitive audit of prospect site',
  fileCount: 4,
  cascadeRisk: true,
  contract: contract('audit', { findings: 'array', trackingInstalled: 'boolean', evidence: 'array' })
});
```

The lifecycle for every task:

1. **Classify.** `trivial`, `complex`, `investigative`, or `customer-copy`. One sentence of reasoning, logged. Skipping classification is not an option; unclassified work is how sessions rot.
2. **Route.** Classification maps to a tier; `resolveModel()` maps the tier to a live model ID, walking the fallback chain against what the runtime actually has available.
3. **Spawn.** Fork when the agent needs conversational context (voice calibration, tone decisions already made upstream). Fresh when the work is self-contained and isolation is the point. `src/agents.js` encodes the heuristic.
4. **Validate.** The result must satisfy the completion contract. Missing fields, wrong types, or empty evidence arrays fail validation.
5. **Retry, then escalate.** One retry at the same tier. Second failure moves the task one rung up the ladder. Apex failure halts.
6. **Track.** Every call lands in the token tracker with agent ID, tier, and exact cost.

This mirrors how a disciplined Claude Code session actually runs: [CLAUDE.md](./CLAUDE.md) carries the protocol, subagents carry the load, MCP servers carry the tool surface, and the main session stays lean enough to survive a full working day.

## Token Economics

The economics are the reason the tier system exists. From `src/tiers.js` pricing:

| Strategy | Blended cost per MTok | Relative |
|----------|----------------------:|---------:|
| 1 Apex investigation | ~$30.00 | 19x |
| 1 Complex worker | ~$6.00 | 3.8x |
| 1 Workhorse task | ~$6.00 | 3.8x |
| 5 parallel Scouts | ~$1.60 each, ~$8.00 total for 5x coverage | 1x per scout |

Five parallel Haiku-class scouts answer five questions for roughly a quarter of what one Opus-class investigation costs, and they finish in wall-clock parallel. That asymmetry is the whole point. The tracker in `src/token-tracker.js` computes this comparison live (`compareStrategies()`) so the decision is a number, not a vibe.

Context hygiene is the other half of token economy. Every tool call's output stays in the orchestrator's context for the rest of the session. Build logs are write-once read-never: they answer one question and then rot in context forever. Fork them out. The [CLAUDE.md](./CLAUDE.md) in this repo shows the full session discipline protocol, including compact triggers and the PICKUP.md handoff pattern that lets any fresh session resume work without a "catch me up" tax.

## Quick Start

```bash
git clone https://github.com/burkecampbell/ai-agent-orchestrator.git
cd ai-agent-orchestrator
npm run example   # runs examples/marketing-agency.js with a mock spawn function
```

The example walks a full agency morning through the framework: scout fan-out for a call list, a Complex-tier competitive audit, an Apex-tier cold email that has to survive the governance gates, and a Workhorse pipeline sync. It runs offline against a mock spawn so you can read the routing, gating, and cost output before wiring in the real Agent SDK.

To use it against live agents, implement one function:

```js
// spawn(job) -> { output, inputTokens, outputTokens }
// job: { tier, model, prompt, maxTokens, fork }
async function spawn(job) {
  // Bridge to the Claude Agent SDK, a Claude Code Task tool,
  // or an MCP-fronted agent runtime. The orchestrator does not care.
}
```

## Repo Map

```
├── CLAUDE.md                    # Production-grade agentic governance file (read this)
├── src/
│   ├── tiers.js                 # Tier definitions, model routing, cost math
│   ├── orchestrator.js          # Classification, routing, contracts, escalation
│   ├── agents.js                # Fork/fresh heuristics, fan-out, reduction
│   ├── governance.js            # Roster gate, dispositions, verify-before-claiming
│   └── token-tracker.js         # Per-agent spend, budgets, strategy comparison
└── examples/
    └── marketing-agency.js      # Full working day through the framework
```

## License

MIT. Patterns are meant to be stolen. The discipline has to be earned.
