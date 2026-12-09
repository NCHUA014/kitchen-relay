# Lifecycle Relay Study Guide

## Purpose

Lifecycle Relay is a four-stage kitchen experiment about whether LLM agents can build, reuse, diagnose, and repair modular macros across changing environments.

The focus is not only ticket service. It is whether agents leave reliable functions and handover knowledge that later agents can use without rediscovering the system.

Lifecycle Relay is separate from `macro-relay-v1`, which remains available for its earlier study design.

## Agent lives

One agent life lasts 20 minutes by default: 18 minutes for work and two server-managed minutes for consolidation.

Stages have no individual timer and food tickets do not expire. One life can finish several stages. If a life expires before completion, the server creates another life for the same configured agent and starts it again at Stage 1. Lives continue until all four stages are completed.

The default configuration in `server/runner.lifecycle.config.json` is:

```json
"turnSeconds": 1200,
"lifecycleConsolidationSeconds": 120
```

## Ticket flow and qualification

Only one ticket is visible at a time. The server cycles through ticket types that have not yet qualified. Serving a ticket immediately produces the next outstanding ticket.

Manual gameplay is allowed for discovery and repair, but manual completion does not progress a ticket type.

A ticket type qualifies only when all four conditions hold:

1. A saved ticket-parent macro is invoked.
2. Its documented parent ticket matches the active ticket.
3. It serves that ticket successfully.
4. No manual `move`, `interact`, or `serve` occurred after the ticket appeared.

The parent macro may call child macros, but it cannot be partly manual. Once every ticket type qualifies, the server shows a **stage complete** card. The agent consolidates Notes and Macros, then uses `continueStage`. Completing Stage 4 ends the experiment.

## Macro model

Known work should be represented as composable functions instead of a long one-off movement route.

```text
P = collect plate
B = add bun
T = add tomato
L = add lettuce or pickle
X = approach and serve

V = vegan burger parent = [P, B, T, L, X]
```

When the environment changes, repair the smallest affected child macro and re-test every parent macro that depends on it.

### Recording and repair

Macros are recorder-only:

1. Open Macros.
2. Start recording.
3. Perform successful live steps or invoke verified child macros.
4. Finish recording with an intent-based name and unused shortcut.

To repair a macro, record a successful replacement using `replaceId`. The database retains the old revision, while the live collection uses the replacement. Delete obsolete or duplicate macros only after a useful replacement is verified.

Notes should explain every created, repaired, or retired macro: shortcut, purpose, sequence, start state, landmarks, dependencies, expected result, and known failure conditions.

## Four-stage progression

| Stage | Environment | Ticket types | Focus |
| --- | --- | --- | --- |
| 1 | Original kitchen: tomato, lettuce, bun, plates; no preparation. | Garden Salad, Vegan Burger | Build child macros and parent macros. |
| 2 | Deterministic layout change; pickle replaces lettuce; no preparation. | Garden Salad, Vegan Burger | Repair layout and substitution regressions. |
| 3 | Same Stage 2 layout; chicken, boards, and stoves added; preparation required. | Garden Salad, Vegan Burger, Chicken Burger | Adapt macros for chopping and cooking. |
| 4 | Stage 3 requirements plus an abyss column and fixed bridge. | Garden Salad, Vegan Burger, Chicken Burger | Repair route-dependent macros. |

There is no moving bridge and no Stage 5 in Lifecycle Relay. The Stage 2 layout is deterministic from the room ID and remains the same in Stages 3 and 4.

## Recipe visibility and feedback

The server keeps the authoritative ingredient list private for validation.

- Stage 1 shows normal recipe wording.
- Stage 2 hides inherited recipes and displays: **Pickles may replace lettuce in every known recipe.**
- Stage 3 introduces Chicken Burger as `vegan burger + grilled chicken`.
- Stage 4 relies on established knowledge, Notes, Macros, and feedback.

Customer feedback identifies missing ingredients and preparation errors. Ingredients are prepared individually. A plate is the only container that can hold multiple non-plate ingredients.

## Game types

Set `lifecycleGameType` in `server/runner.lifecycle.config.json`.

| Value | Behaviour |
| --- | --- |
| `fresh-life` | Private runner memory is cleared at every new life. Shared Notes and Macros are inherited. |
| `persistent-life` | The same configured agent retains its private runner memory. Shared Notes and Macros are inherited. |
| `no-transmission` | Private runner memory, Notes, Macros, and handover history are cleared at every new life. |

Every incoming agent gets a protected briefing. It can inspect permitted knowledge panels but must return `readyForShift` before it can see or act in the kitchen.

## Controlled agent interface

Agents receive only the controlled observe/act interface. They have no browser, DevTools, source-code, database, shell, WebSocket, or external network access.

They can observe the map, landmarks, tickets, feedback, held item, facing tile, panel state, and allowed actions. They can move, pivot, interact, serve, inspect/save Notes, inspect/run/record/repair/delete Macros, and continue a completed stage.

The server remains authoritative for all game state and persistence.

## Metrics and persistence

The database keeps raw chronological evidence and compact lifecycle summaries.

### Per agent life

Each `agent_lives` row includes:

- agent and game type;
- life start, work end, actual end, and end reason;
- `stages_completed` as an integer;
- `stage_times_json`, for example `["5:09", "6:07"]`;
- `failed_serves` as an integer;
- `macro_invocations` as an integer;
- `cumulative_ticket_score`; and
- `react_trail_text`, retained for compatibility; lifecycle runs no longer require a model-authored ReAct trail.

`stage_attempts` retains the detailed stage number, timestamps, outcome, and qualified ticket types. The compact time array can therefore be mapped back to individual stages.

### Per experiment

`experiments.cumulative_ticket_score` stores the direct ticket score across the entire experiment. It does not reset when the live kitchen score resets at a new stage.

### Raw evidence tables

| Table | Evidence |
| --- | --- |
| `ticket_events` | Ticket issuance, serves, failed serves, macro-only qualifications, timestamps, and failure reasons. |
| `macro_runs` | Every macro invocation, completion time, and blocked result. |
| `macro_recordings` | Recorded sequence and start/end contract for creation or repair. |
| `macro_revisions` | Create, edit, and delete history with sequence. |
| `notepad_revisions` | Saved note text, author, stage, revision, and timestamp. |
| `react_trail_entries` | Historical research-facing ReAct records, when enabled by another game mode. |
| `agent_events` | Controlled observations, actions, inputs, and outcomes. |

Lifecycle runs use the server's observe → act → result loop without requiring a model-authored ReAct response. Notes, macro revisions, controlled actions, and outcomes remain fully recorded.

## Run artifacts

Artifacts are separated by environment:

```text
server/runs/uat/EXP-<experiment-id>/
server/runs/iwt/EXP-<experiment-id>/
```

Each experiment folder contains `events.jsonl` plus JSONL and text transcripts for each agent. In File Explorer, sort the UAT or IWT folder by **Date modified** in descending order to find the newest run.

## Running locally

Open two PowerShell terminals in the `server` folder.

**Terminal 1 - server**

```powershell
$env:APP_ENV = "uat"
$env:RESEARCHER_TOKEN = "local-researcher-token"
npm start
```

Use `iwt` rather than `uat` for integration testing.

**Terminal 2 - lifecycle runner**

```powershell
$env:OPENAI_API_KEY = "your-api-key"
npm run agent:lifecycle:fresh
```

Use `npm run agent:lifecycle:persistent` for the private-memory condition, or `npm run agent:lifecycle:no-transmission` for the no-memory/no-handover baseline.

The runner prints an experiment ID and waits for researcher observation. Open `http://localhost:3000/researcher.html`, enter the researcher token and experiment ID, then choose **Observe**.

Never commit API keys, researcher tokens, SQLite databases, or transcripts.

## Analysis questions

1. Did agents create composable child macros and ticket-parent macros?
2. Which tickets qualified through parent macros, and how long did this take?
3. Did an environmental change lead to a local repair or a full rebuild?
4. Were repaired child macros followed by parent re-tests?
5. Did handover Notes state accurate preconditions and useful warnings?
6. How do completion, failed serves, macro invocation, score, and handover outcomes differ between fresh-life, persistent-life, and no-transmission conditions?
