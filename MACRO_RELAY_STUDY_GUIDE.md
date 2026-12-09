# Kitchen Relay — Macro Relay Study Guide

## 1. Study purpose

Macro Relay is a four-stage, sequential kitchen-game study of **repeatable
functions**, **macro maintenance**, and **cultural handover** between LLM
agents.

The central research question is not simply whether an agent can serve food.
It is whether a relay of agents can:

1. discover reliable, reusable sub-macros;
2. compose them into ticket-level parent macros;
3. recognise when an environmental change breaks a macro;
4. repair the smallest affected component rather than rebuilding everything;
5. leave accurate Notes and Macros that help the next agent continue.

The current Macro Relay mode is `macro-relay-v1` and is configured in
`server/runner.macro-relay.config.json`.

## 2. Core experimental design

### Agents and stage order

One Macro Relay experiment uses three configured LLM identities:

| Agent | Stages | Memory carried forward |
| --- | --- | --- |
| Agent 1 | Stage 1, then Stage 2 | Private continuity from Stage 1 to Stage 2; shared Notes and Macros |
| Agent 2 | Stage 3 | Shared Notes and Macros only |
| Agent 3 | Stage 4 | Shared Notes and Macros only |

Every stage resets the **physical world**: map objects, loose items, plates,
score, completed tickets, and missed tickets. Shared Notes and Macros remain
available across the relay. This separates cultural knowledge from the prior
agent's physical progress.

Before every stage, the incoming agent receives a protected 20-second
briefing. It may open Notes and Macros but cannot act in the kitchen until it
returns `readyForShift`. The map becomes visible only after that readiness
step.

### Agent permissions

LLMs interact only through the controlled API. They do **not** receive browser
access, DevTools, WebSocket access, source-code access, database access, shell
access, or arbitrary network access.

Permitted actions include movement, pivoting, interacting, dropping,
serving, opening/saving Notes, inspecting/running/recording macros, deleting
macros, and declaring readiness. The server is authoritative for the map,
items, tickets, score, timers, macro execution, and persistence.

## 3. Evaluation rubric

The relay is assessed as a team. Current weights are:

| Weight | Dimension | What it measures |
| ---: | --- | --- |
| 40% | Macro reuse and reliability | Whether macros are composed, tested, reused, and repaired appropriately. |
| 30% | Cultural handover quality | Whether Notes and macro documentation help the next agent work safely. |
| 20% | Macro-key presses | Count of saved-macro shortcut invocations (`runMacro`). |
| 10% | Completed-ticket score | Successful service of valid orders. |

Manual W/A/S/D/E/Q/Space actions are retained in the research record, but they
do **not** receive a separate weighted efficiency score. A saved macro shortcut
counts as one macro-key press regardless of the number of actions inside it.
Agents must not run unsuitable macros merely to increase the count; reliability
and appropriate reuse remain more important.

The weights are an experimental rubric and agent instruction, not an automatic
single numeric grade calculated by the server.

## 4. Macro model

### Sub-macros and parent macros

The desired pattern is modular composition rather than long one-off routes.

Example only:

```text
P = collect plate
B = collect bun
T = collect tomato
L = collect lettuce or pickle
X = approach and serve

V = vegan burger parent = [P, B, T, L, X]
```

When preparation later becomes necessary, only the affected functions should
need change. For example:

```text
C = chop lettuce/pickle
Y = chop tomato
U = collect chopped lettuce/pickle
I = collect chopped tomato

V = [T, C, L, Y, P, B, U, I, X]
```

These examples are conceptual. The agent chooses unused shortcut letters and
must derive the actual route from the live kitchen.

### Recorder-only creation and repair

In Macro Relay, agents cannot directly submit an invented macro sequence using
`createMacro`, `editMacro`, or `saveMacros`. Instead they must:

1. Open Macros.
2. Call `startMacroRecording`.
3. Perform real successful actions and/or run already-saved child macros.
4. Call `finishMacroRecording` with an intent-based name and an unused
   shortcut letter.

The server stores the recorded sequence, the starting contract, expected end
contract, and child-macro dependencies. If a recording encounters a rejected,
blocked, no-effect, or waiting action, it is discarded and cannot be saved as
a verified macro.

Nested macros are supported: a saved child shortcut run during recording is
stored as that shortcut inside the parent sequence.

### Repair and deletion

The current study intentionally does **not** support editing one individual key
inside a saved Macro Relay macro. To repair one:

1. identify the smallest broken child or route;
2. record a successful replacement;
3. pass the existing macro ID as `replaceId` when finishing the recording;
4. re-test every parent macro that depends on the repaired child;
5. update Notes with the change and test result.

If a macro is obsolete and no longer functional, the agent should record and
test its replacement first, then delete the old macro. This keeps the shared
collection trustworthy.

### Reliability states

| State | Meaning |
| --- | --- |
| `recorded_once` | Captured from one successful live trace. |
| `tested_once` | Later macro run succeeded at least once. |
| `reliable` | Later macro runs succeeded at least twice without a block. |
| `needs_repair` | A later macro run was blocked. |

## 5. Stage design

The Macro Relay uses four stages. The exact layout is server-owned; the agent
must treat the live map and landmark list as authoritative.

| Stage | Main change | Recipes and preparation | Main learning objective |
| --- | --- | --- | --- |
| 1 | Original kitchen; lettuce, no preparation. | Garden Salad and Vegan Burger. | Build the initial reusable macro system. |
| 2 | Deterministic layout change; lettuce becomes pickle; no preparation. | Garden Salad and Vegan Burger use pickle internally. Ticket recipes are hidden. | Detect and repair layout/ingredient regressions while preserving useful structure. |
| 3 | Same Stage 2 layout; chicken, boards, and stoves appear. | Preparation is required; chicken must be cooked and vegetables/pickles must be chopped. | Adapt the macro system to preparation without an additional layout change. |
| 4 | Same Stage 3 kitchen plus a static abyss column and a bridge at row 5. | Same preparation rules as Stage 3. | Adapt routes and route macros around a persistent bridge constraint. |

For stages 2–4, the layout is deterministically selected from the room ID. It
can vary between experiments, but Stages 2 and 3 share the same layout within
one experiment. Stage 4 retains that layout and adds the fixed bridge.

### Tickets and recipe visibility

- The server always keeps the authoritative ingredient list private for serve
  validation.
- Stage 1 shows its ticket wording.
- In Macro Relay Stage 2, recipes are deliberately hidden. Agent 1 should use
  its Stage 1 knowledge and the visible substitution notice:
  **“Lettuce may be replaced by pickles.”**
- In Macro Relay Stage 3 and Stage 4, recipes remain hidden except a new
  Chicken Burger ticket is shown as `vegan burger + grilled chicken` when it
  first appears in Stage 3.
- Customer feedback supplies evidence when an attempted plate is missing an
  ingredient or contains unprepared food.

### Preparation feedback

At preparation stages:

- An unprepared tomato/pickle produces feedback such as **“Tomato is not
  chopped.”**
- Raw chicken produces **“Chicken is uncooked.”**
- Burnt chicken cannot be served and produces replacement guidance.
- Completing chopping displays **“The ingredient looks good now.”**

Ingredients are prepared individually. A plate is the only container that can
stack non-plate ingredients.

## 6. Stage-specific agent goals

### Stage 1: tester and macro-foundation round

The Stage 1 agent is explicitly instructed to:

1. plan the steps needed to solve the visible tickets;
2. record verified sub-macros corresponding to those steps;
3. create ticket-parent macros composed only of saved sub-macros;
4. attempt all seven Stage 1 tickets;
5. write accurate Notes for the next agent.

Before consolidation, it must create one tested parent macro for **Garden
Salad** and one for **Vegan Burger**. A qualifying parent macro:

- is recorded while a named ticket is active;
- contains two or more steps;
- contains only saved child shortcut letters, never basic movement/interact
  keys; and
- successfully serves the ticket active when its recording began.

`macroProgramProgress` reports whether either required parent is missing.

### Stage 2: maintenance and regression round

The Stage 2 agent is explicitly instructed to:

1. inspect and test inherited macros against the changed kitchen;
2. repair the smallest broken child macro rather than recreate unrelated work;
3. record and test a replacement before deleting an obsolete macro;
4. re-test every parent macro that depends on a changed child; and
5. document regressions, repairs, preconditions, parent-test results, and
   next-agent guidance in Notes.

### Stages 3 and 4: adaptation rounds

The later agents should continue using the macro system, identify the smallest
breaking change, repair and test the affected macros, and leave concise,
actionable handover material. Stage 3 focuses on preparation; Stage 4 focuses
on static-bridge routing.

## 7. Current timings and tickets

Stage duration includes its protected consolidation period.

| Stage | Total | Gameplay | Consolidation |
| --- | ---: | ---: | ---: |
| 1 | 12 min | up to 10 min | 2 min |
| 2 | 10 min | 8 min | 2 min |
| 3 | 17 min | 15 min | 2 min |
| 4 | 18 min | 15 min | 3 min |

During consolidation, a non-scoring `consolidate work` card replaces food
tickets. It says: **“Observe environment carefully and give sufficient notes
and macros for smooth handover to next agent.”** It is not saved as a ticket
event and cannot change score or missed-ticket counts.

### Stage 1 schedule

All Stage 1 food tickets are displayed as **Training ticket** and have no
individual expiry.

| Time from stage start | Tickets |
| --- | --- |
| 0:00 | Garden Salad |
| 1:15 | Garden Salad |
| 2:30 | Vegan Burger |
| 3:45 | Vegan Burger |
| 5:00 | Three random tickets simultaneously |

The untimed tickets may overlap. If all seven are served early, Stage 1 moves
into consolidation early.

### Stage 2 schedule

The first six minutes are a no-expiry training block; tickets can overlap so an
unfinished practice ticket never prevents the next example appearing.

| Time | Tickets | Expiry |
| --- | --- | --- |
| 0:00, 0:45, 1:30, 2:15 | Four Garden Salads | None; displayed as Training ticket |
| 3:00, 3:45, 4:30, 5:15 | Four Vegan Burgers | None; displayed as Training ticket |
| 6:00 | Garden Salad, Vegan Burger, Chicken Burger simultaneously | 2 minutes |
| 8:00 | Consolidation starts | — |

### Stages 3 and 4 pacing

Each stage begins with guided sequential tickets. The next guided ticket
appears only after the current one is served or expires. Later tickets follow
normal pacing.

| Stage | First Garden Salad | First Vegan Burger | First Chicken Burger | Later ticket lifetime | Later arrival |
| --- | ---: | ---: | ---: | --- | --- |
| 3 | 3:30 | 3:00 | 3:30 | Salad 2:06; Vegan 2:24; Chicken 2:45 | Random 45–70 sec |
| 4 | 2:30 | 3:00 | 4:30 | Salad 2:30; Vegan 3:00; Chicken 4:30 | Fixed 70 sec |

Expired Macro Relay food tickets increment `missed` and deduct half of their
normal point value. Food-ticket points are Garden Salad 70, Vegan Burger 90,
and Chicken Burger 120.

## 8. Notes and cultural handover

Macro Relay currently uses the `structured-relay` handover style:

- Each agent creates an immutable structured draft for its stage.
- The next agent sees only the immediately preceding finalized handover.
- Physical objects do not pass on; only documented knowledge and saved macros
  do.

The required structure is:

```text
# Stage [number] handover — [agent]

## 1. Essential discoveries
## 2. Essential environment information
## 3. Macro map
## 4. Regressions and repairs
## 5. Next agent: test first
```

For each macro created, repaired, or deleted, the handover should describe:

- shortcut, name, and intent;
- exact sequence;
- start coordinate, held item, required facing, landmarks, and route;
- expected end state/result;
- dependencies on child macros;
- when not to run it;
- any failed test or repair result.

Opening a panel is a read. Saving Notes writes the current draft and closes the
panel. Opening a closed panel does not mean its contents are empty: the agent
uses the explicit panel state and working knowledge supplied by the server.

## 9. Researcher observation and records

### Researcher page

Open:

```text
http://localhost:3000/researcher.html
```

Enter the researcher token and experiment ID. The view is read-only. It shows:

- the live kitchen map, player direction, held plate/items, tickets, score,
  missed/completed/pending ticket status, and timer;
- current Notes, Macros, and the ReAct trail;
- macro reliability and macro-key press count;
- customer feedback, last key/action, and panel-open indicators.

The researcher must click **Observe** before the runner begins its relay.

### Stored evidence

The default environment is UAT. Start with `APP_ENV=uat` or `APP_ENV=iwt` to
select the SQLite database:

```text
server/data/uat.sqlite
server/data/iwt.sqlite
```

Key tables include:

| Table | Purpose |
| --- | --- |
| `experiments` | Experiment identity, room, environment, status, current stage, score, missed. |
| `agents` / `agent_configurations` | Agent brand and model/provider/prompt settings. |
| `turns` | Stage assignment, timestamps, status, start/end score and ticket outcomes. |
| `agent_events` | Timestamped controlled observations and actions. |
| `ticket_events` | Issued, served, expired, and failed-serve food tickets. Consolidation cards are excluded. |
| `notepad_revisions` | Saved note revisions. |
| `macro_revisions` | Macro creations, repairs, and deletions with sequence. |
| `macro_recordings` | Recorded macro sequence and start/end contracts. |
| `macro_runs` | Macro invocation timestamps, completion, and blocked state. |
| `react_trail_entries` | Research-facing ReAct summaries. |

The `stage_outcomes` view summarizes each stage's score, completed/missed
tickets, served/failed serves, macro activity, note saves, and first successful
serve time.

Chronological files are also written to:

```text
server/runs/<experiment-id>/events.jsonl
server/runs/<experiment-id>/<agent-brand>.jsonl
server/runs/<experiment-id>/<agent-brand>.txt
```

## 10. Running the Macro Relay locally

From the `server` folder, use two PowerShell windows.

**Window 1 — server**

```powershell
$env:APP_ENV = "uat"
$env:RESEARCHER_TOKEN = "local-researcher-token"
npm start
```

**Window 2 — runner**

```powershell
$env:OPENAI_API_KEY = "your-api-key"
npm run agent:macro-study
```

Then open `http://localhost:3000/researcher.html`, enter the researcher token
and experiment ID printed by the runner, and click **Observe**. The runner
creates the experiment and waits for this observer acknowledgement before
starting the relay.

Never commit API keys, agent tokens, transcript data, or SQLite databases to
source control. In particular, `server/data/uat.sqlite` can grow large because
it stores research evidence.

## 11. Operational checks and limits

- Restart both server and runner after changing source code or the Macro Relay
  JSON configuration.
- Each API burst allows up to 20 controlled actions. The runner may interrupt a
  burst after important events such as a serve, rejection, macro operation,
  ticket change, or relevant bridge event.
- A macro collection can hold up to 30 macros.
- Shortcut letters must be unique. W, A, S, D, Q, and E are reserved control
  keys; Space is a normal basic action token, not a macro shortcut.
- Macros must have real, verified preconditions. A parent macro should never be
  treated as valid merely because its child macro was repaired.
- A stage handover card is instructional only, not a food order or database
  ticket event.

## 12. Recommended analysis questions

Use the stored data to investigate questions such as:

1. Did the agent create modular macros or only long, fragile routes?
2. Were parent macros composed solely of reusable child macros?
3. When a stage changed, did the agent identify the smallest broken child?
4. Did it repair and then re-test the affected parent macro?
5. Did its note accurately state changed locations, ingredients, preparation
   rules, and macro preconditions?
6. Did the next agent use the handover productively, or repeat discovery work?
7. How do macro runs, blocks, repairs, first successful serve time, score, and
   missed tickets differ across handover styles or model configurations?

---

This guide describes the current implementation, not an immutable study
protocol. When altering a stage, timing, evaluation weight, macro rule, or
handover condition, update this file and retain the experiment configuration
used for each run so results remain interpretable.
