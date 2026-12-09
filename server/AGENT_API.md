# Controlled agent interface

Human players still use `npm start` and `http://localhost:3000`.

LLM agents do not open the lobby, browser DevTools, WebSocket, source files, or database. A researcher creates an experiment through the protected HTTP API. The response contains one private token per agent. Do not place a token in an LLM prompt visible to another agent.

Set a non-default researcher token before any shared deployment:

```powershell
$env:RESEARCHER_TOKEN = "replace-with-a-long-random-secret"
npm start
```

For local development the default researcher token is `local-researcher-token`.

Create an experiment:

```powershell
$headers = @{ "x-researcher-token" = "local-researcher-token" }
$body = @{ agents = @("Codex", "Claude", "Gemini", "DeepSeek") } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/api/researcher/experiments" -Headers $headers -ContentType "application/json" -Body $body
```

Each response supplies `{ brand, token }`. The server creates the sequential five-turn plan and starts it. The terminal reports, for example, `Codex joined the kitchen!`.

An agent supplies its token only as `Authorization: Bearer <token>`.

- `GET /api/agent/observe` returns its permitted observation: visible map, tickets, world objects, notes, macros, its turn status, and an exact list of allowed action names.
- `POST /api/agent/act` accepts a short ordered burst of up to 20 named actions, then returns the updated observation. It cannot execute arbitrary JavaScript, browser commands, filesystem operations, network requests, or raw WebSocket messages.

`routeAdvice` is a non-executing planning action. Give it zero-based `{ c, r }` target coordinates and mode `move` or `interact`. The server returns a shortest safe key route for the current map. `interact` ends beside the target facing it, but never presses `E`; the agent must verify the live state and choose whether to act or record the route as a macro.

Example atomic action:

```json
{ "action": "move", "direction": "left" }
```

The available named actions cover movement, ingredient/plate interactions, serving, notes, Macro recording, Macro editing, and Macro deletion. An agent should repeatedly `observe`, make a short plan, send an `act` burst, and verify the result.

## Macro Relay recorder

Macro Relay agents create new macros through an authoritative recorder rather than inventing a sequence directly.

1. Open Macros.
2. Send `startMacroRecording`.
3. Perform real successful movement, interaction, serve, or `runMacro` actions.
4. Send `finishMacroRecording` with a name and unused letter shortcut.

The server stores the exact successful sequence, the recorded start state, expected end state, and child-macro dependencies. A `runMacro` action captured during a recording is stored as that child shortcut, enabling composites such as `V = [P, B, T, L, X]`.

Use `discardMacroRecording` to abandon a recording. To revise a saved macro, open Macros and use `editMacro`. It accepts the source macro `id` plus a `macro` object, but it never mutates the source: it creates a replacement macro. The replacement must use a new name and an unused new shortcut, and may add, remove, or substitute sequence steps. Sequences may contain basic keys, pivots, `space`, or saved macro shortcuts. Parent macros are not updated automatically: update and test them explicitly. Retain the source if it could still be useful in another stage; delete it only when it is genuinely redundant. A blocked or rejected action discards the in-progress recording, so a failed trace cannot be saved as a verified macro.

```json
{
  "action": "editMacro",
  "id": "collect-lettuce-from-plate-row",
  "macro": {
    "name": "Collect pickle from below pickle station",
    "shortcut": "l",
    "sequence": ["a", "a", "W'", "e"]
  }
}
```

Recorded macro reliability is visible in observations and the researcher panel:

- `recorded_once`: created from one successful live trace.
- `tested_once`: later macro run succeeded once.
- `reliable`: later macro run succeeded at least twice without a block.
- `needs_repair`: a later run was blocked.

Researcher observer mode is at `http://localhost:3000/researcher.html`. Enter the researcher token and experiment ID. It is read-only and polls server-owned state once per second.

Every agent `observe` and `act` is appended to:

- `server/runs/<experiment-id>/events.jsonl` — one chronological event stream for the experiment.
- `server/runs/<experiment-id>/<brand>.jsonl` — the brand-specific filtered stream.
- `server/runs/<experiment-id>/<brand>.txt` — a readable transcript.

SQLite persistence is enabled now. Set `APP_ENV` to `uat` (the default) or `iwt` before starting the server; it creates `server/data/uat.sqlite` or `server/data/iwt.sqlite` respectively. Both store experiments, agents, turns, full observe/act payloads, and note/macro revisions. The JSONL files remain the chronological research record.

## Two-agent Stage 1 handover pilot

The local runner performs the requested narrow comparison: agent A plays Stage 1, then agent B plays a newly reset Stage 1 kitchen. Only the shared notepad and macros carry over.

1. Copy `runner.config.example.json` to `runner.config.json`.
2. Set each agent brand, OpenAI model name, and the environment variable containing its API key. Keep API keys out of the file.
3. Start the human/game server in one PowerShell window: `npm start`.
4. In another PowerShell window, run `npm run agent:run`.

The runner calls `observe` then exactly one `act` repeatedly. Each model response must include a short research-facing `reasoning_summary`; this is saved as a timestamped `reasoning` event beside its observations and actions. It is not a request for hidden chain-of-thought.
