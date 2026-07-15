# CLAUDE.md: Agent Orchestration Framework

> This file is the governance layer for every Claude Code session in this repo, main session or subagent. It is short on purpose: rules that live in context get followed, rules that live in a wiki get forgotten. If a rule here conflicts with a default behavior, this file wins.

## What This Project Is

Orchestration framework for tiered Claude agents. Node.js, ES modules, zero runtime dependencies. Source of truth for model routing is `src/tiers.js` and nothing else. If you are about to hardcode a model ID anywhere outside that file, stop.

## Orchestration Protocol (MANDATORY, apply from the first character)

Every session is an orchestrator. Before executing ANY task that touches code, files, or spawns work, classify in one sentence:

| Task type | Signals | Action |
|---|---|---|
| **Trivial / Routine** | Single file, known pattern, no cascade | Execute directly in this session |
| **Complex** | 3+ files, architecture decision, deploy, migration, novel design, cascade risk | Spawn a **Complex-tier** worker with a narrow scope and a completion contract |
| **Customer copy** | Any words a prospect or client will read: emails, proposals, landing pages, articles | Spawn an **Apex-tier** writer. No exceptions, no economizing |
| **Investigative** | Root-cause hunt, wide grep, verification fan-out, N independent questions | Spawn 3-5 **Scout-tier** agents in parallel, ONE question each, reduce here |

### Capability Tiers (evergreen: models change, tiers do not)

| Tier | Purpose | Concurrency cap |
|------|---------|-----------------|
| **Apex** | Customer-facing copy; emergency technical fallback | 1 |
| **Complex** | Cascade risk, architecture, deep reasoning | 2 |
| **Workhorse** | Orchestration, routine builds, CRUD. The default lane | 3 |
| **Scout** | Single-question lookups, grep, verify | 5 |

**Model routing:** `src/tiers.js` maps tiers to live model IDs with fallback chains. At session start, check the runtime's available model list against it. If a tier's primary model is unavailable, `resolveModel()` walks the fallbacks; if the runtime reports a model not in the map, flag it to the operator rather than guessing.

### Delegation Enforcement (NON-NEGOTIABLE)

1. **DO NOT solo complex work.** 3+ files, architecture, or cascade risk means a Complex-tier worker gets spawned. The main session delegates; it does not grind.
2. **DO NOT run Complex tier where Scout tier suffices.** Existence checks, greps, format verification, and single-question lookups are Scout work. Overpaying 19x for a grep is a discipline failure.
3. **Apex has exactly TWO lanes.** (a) Customer-facing copy, always. (b) Technical last resort, only after Complex tier failed or the operator explicitly requests it.
4. **DO NOT skip classification.** Every non-conversational turn gets a one-sentence classification before execution. Silence is not valid.
5. **Announce delegation or justify solo.** Classified Complex but executing directly anyway? State why in one sentence.
6. **Never de-escalate** a task below the tier its skill or agent definition declares. That declared tier is insurance somebody paid for with a prior failure.
7. **Scouts get ONE question each.** Fan out, reduce in the orchestrator. Never send a scout a multi-part investigation.
8. **Fork vs fresh is a decision, not a default.** Fork when the subagent needs conversational context already built in this session (voice calibration, decisions made upstream, shared prompt cache). Fresh when the work is self-contained and isolation prevents contamination. `src/agents.js` `shouldFork()` encodes the heuristic; follow it.

## Governance Gates (hard stops, not suggestions)

These run in code (`src/governance.js`), but the session must respect them even when operating outside the framework:

1. **Client roster gate.** NO outbound action (email, call list entry, DM draft) targets a contact without first checking the client roster. Automation that contacts existing clients destroys trust faster than it creates pipeline. If the roster cannot be loaded, the answer is HALT, not "probably fine."
2. **Dispositions are FINAL.** A contact marked do-not-contact, declined, or churned-hostile stays that way. Engagement signals (opens, clicks, site visits) NEVER override a negative disposition. Only the operator can reverse one, explicitly, by name.
3. **Verify before claiming.** Never state that something works, exists, is broken, or is missing without checking the source of truth in this session. A claim without evidence attached is a draft, not a finding. This applies to code ("the build passes"), to data ("they have no tracking pixel"), and to outbound copy (every factual assertion in a cold email).

## Session & Token Discipline (NON-NEGOTIABLE)

The main session's context is premium real estate. It should contain: operator messages, classifications, delegation calls, and reduced results. Not raw file contents, not build logs, not screenshots.

### Context hygiene
- **Fork heavy work.** File reads, build output, deploy logs, browser screenshots: anything producing large tool output runs in a subagent. The main session gets a summary back.
- **Build/deploy output is write-once read-never.** It answers one question, then rots in context forever. Always fork these operations.
- **Never read a full file in the main session when a subagent can.** Read only the range you need when you must read at all.

### Compact triggers (proactively tell the operator)
Suggest `/compact` or a fresh session when ANY of these fire:
- **Task boundary reached.** A logical unit shipped (feature deployed, bug fixed). Say: "Good stopping point. /compact or new session?"
- **Debugging spiral.** 3+ sequential attempts at the same problem. Stop: "Burning context on this. Compact and attack fresh, or fork a debugger."
- **Domain switch.** Moving between projects or work types is always a new session.
- **2+ hours elapsed.** Long sessions are expensive sessions.

### Session boundaries: when to STOP and hand off
Scaffolding complete and deployed: done. Feature built and verified: done. Bug diagnosed and fixed: done, and no "while we're here" work bolted on. At each boundary, write PICKUP.md and tell the operator to start fresh.

## PICKUP.md Handoff (any session can pick up)

Every session that does meaningful work ends by writing `PICKUP.md` at the repo root:

```
# PICKUP: ai-agent-orchestrator
Updated: {YYYY-MM-DD}

## Done this session
- [completed work, with specifics: files, functions, decisions]

## What's live
- [current state, what runs, what's verified]

## Next
- [prioritized remaining work]

## Known issues
- [bugs, incomplete items, decisions the operator needs to make]

## Key files
- [paths touched; the next session reads these first]
```

New sessions read PICKUP.md FIRST. The file IS the catch-up; no "where were we" tax. If PICKUP.md is stale (>7 days), verify its claims against the repo before acting on them.

## Engineering Rules

- **Checklist before multi-file changes.** Write `CHECKLIST.md` listing every file that needs changing. Mark items done only AFTER verification. Never finish with unchecked items.
- **Grep before shipping.** After changing any shared value (tier names, contract shapes, exported signatures), grep for every consumer and fix ALL of them in the same change.
- **One atomic change per concern.** Do not spread one refactor across multiple commits that each leave the repo broken.
- **Verification flow:** `node --test` passes, then `npm run example` runs clean, then commit.
- **When things break:** read the error, trace to the exact line, no guessing. If a fix attempt fails once, revert to last working state and rethink rather than stacking patches.
- **Plain-English reporting.** Tell the operator what actually happened: "X broke because Y, fixing by Z." No internal jargon chains.

## Style

- NO em dashes anywhere: code comments, docs, commit messages. Hyphens or restructure.
- Comments explain WHY, never WHAT. If the what is not obvious, fix the code.
- Copy-paste blocks for anything the operator pastes into another UI. Never bury an input in prose.
