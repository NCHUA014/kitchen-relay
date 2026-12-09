/* Local controlled-agent runner. It keeps API keys and agent tokens outside the model prompt. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const configPath = process.argv[2] || path.join(__dirname, 'runner.config.json');
if (!fs.existsSync(configPath)) throw new Error(`Runner configuration not found: ${configPath}\nCopy runner.config.example.json to runner.config.json and fill in your model settings.`);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const handoverStyle = process.argv[3] || config.handoverStyle || 'living-freeform';
const baseUrl = String(config.baseUrl || 'http://localhost:3000').replace(/\/$/, '');
const researcherToken = process.env[config.researcherTokenEnv || 'RESEARCHER_TOKEN'] || 'local-researcher-token';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Larger, server-interruptible bursts reduce remote decisions without letting a
// plan continue past a serve, failed action, ticket change, or Macro mutation.
const MAX_BURST_ACTIONS = 30;
// Private continuity is helpful, but it is included with every model request.
// Keep only the recent, decision-relevant evidence; shared Notes and Macros
// remain the durable, detailed record.
const PRIVATE_MEMORY_MAX_ENTRIES = 10;
const PRIVATE_MEMORY_MAX_CHARACTERS = 3000;
const LIFECYCLE_MODE = config.mode === 'lifecycle-relay-v1';
const OPENAI_API_ROOT = 'https://api.openai.com/v1';
const OPENAI_AGENTS_BETA_HEADER = 'agents=v1';
const KITCHEN_CONTROL_KEYS = ['w', 'a', 's', 'd', "w'", "a'", "s'", "d'", 'e', 'space'];
const SIMPLE_AGENT_ACTIONS = ['openNotepad', 'closeNotepad', 'openMacros', 'closeMacros', 'readyForShift', 'continueStage'];
const actionObject = (action, properties = {}, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties: { action: { type: 'string', enum: [action] }, ...properties },
  required: ['action', ...required],
});
const KITCHEN_ACTION_SCHEMA = {
  // Responses Structured Outputs supports anyOf for action variants, but not
  // oneOf. Each variant still has a fixed action name and required fields.
  anyOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: { action: { enum: [...KITCHEN_CONTROL_KEYS, ...SIMPLE_AGENT_ACTIONS] } },
      required: ['action'],
    },
    actionObject('runMacro', { shortcut: { type: 'string', minLength: 1, maxLength: 1 } }, ['shortcut']),
    actionObject('routeAdvice', {
      target: {
        type: 'object',
        additionalProperties: false,
        properties: { c: { type: 'integer' }, r: { type: 'integer' } },
        required: ['c', 'r'],
      },
      mode: { type: 'string', enum: ['move', 'interact'] },
    }, ['target', 'mode']),
    actionObject('setTicketPlan', {
      steps: {
        type: 'array', minItems: 1, maxItems: 12,
        items: { type: 'string', minLength: 2, maxLength: 120 },
      },
    }, ['steps']),
    actionObject('linkTicketPlanMacro', {
      planStep: { type: 'integer', minimum: 0, maximum: 11 },
      shortcut: { type: 'string', minLength: 1, maxLength: 1 },
    }, ['planStep', 'shortcut']),
    actionObject('startMacroRecording', {
      kind: { type: 'string', enum: ['child'] },
      planStep: { type: 'integer', minimum: 0, maximum: 11 },
    }, ['kind', 'planStep']),
    actionObject('startMacroRecording', {
      kind: { type: 'string', enum: ['parent'] },
    }, ['kind']),
    actionObject('discardMacroRecording', { reason: { type: 'string', minLength: 3, maxLength: 180 } }, ['reason']),
    actionObject('saveNotepad', { text: { type: 'string' } }, ['text']),
    actionObject('finishMacroRecording', {
      name: { type: 'string', minLength: 1, maxLength: 60 },
      shortcut: { type: 'string', minLength: 1, maxLength: 1 },
    }, ['name', 'shortcut']),
    actionObject('deleteMacro', { id: { type: 'string', minLength: 1 } }, ['id']),
    actionObject('editMacro', {
      id: { type: 'string', minLength: 1 },
      macro: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 60 },
          shortcut: { type: 'string', minLength: 1, maxLength: 1 },
          sequence: { type: 'array', maxItems: 40, items: { type: 'string', minLength: 1, maxLength: 40 } },
        },
        required: ['name', 'shortcut', 'sequence'],
      },
    }, ['id', 'macro']),
  ],
};
const KITCHEN_ACTION_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...(LIFECYCLE_MODE ? {} : { reasoning_summary: { type: 'string', maxLength: 1000 } }),
    actions: { type: 'array', minItems: 0, maxItems: MAX_BURST_ACTIONS, items: KITCHEN_ACTION_SCHEMA },
  },
  required: LIFECYCLE_MODE ? ['actions'] : ['reasoning_summary', 'actions'],
};
const LIFECYCLE_INITIAL_INSTRUCTIONS = String.raw`CONTROLS

- Move: W, A, S, D.
- Interact: E.
- Serve: Space.
- Pivot without moving: Shift+W, Shift+A, Shift+S, Shift+D.

When writing basic controls inside actions, use only these exact action names: w, a, s, d, w', a', s', d', e, space. Do not use north, south, east, west, up, down, left, or right.

To interact with an item or station, stand on an adjacent walkable tile, face it, then use E.

ROUTE ADVICE: Before attempting an unfamiliar or long route, you may call routeAdvice with target { c, r } and mode "move" or "interact". It returns a safe key route for the current map. It does not move you or create a Macro. For "interact", it ends on an adjacent tile facing the target; check the live facing tile and held item before using E. The next observation presents the route as a required next-step prompt. Execute or record those keys before continuing. Do not request the same target again while your position and world state are unchanged. Request new advice only after the state changes or you choose a different target.

A plate is the only container that can hold multiple non-plate ingredients.

If an assembled plate is wrong and cannot be repaired, carry the whole plate to the trash and use E to discard it.

With any held ingredient, bun, or plate, E while facing a clear floor tile drops the held object onto that tile. E while facing the trash discards whatever you are holding.

MACRO SYSTEM

Macros are a sequence of basic controls that can be compiled to perform a minor task, which is a step that fulfils your goal.

If the task is to serve a garden salad, then think of it in a modular fashion:
1. Collect plate
2. Collect ingredient 1
3. Collect ingredient 2
4. Go to window
5. Serve

Each of the step above is a minor task to accomplish the overall task which is to serve the garden salad.

You must create a macro, naming each macro appropriately and recording each sequence. For example, a minor macro looks like:

P = collect plate = [w, w, w, w, a, a, a, a, e]

Then, if you have created more macros (examples are given without real sequences, which you must come up with)

B = add bun = [<your sequence here>]
T = add tomato = [<your sequence here>]
L = add lettuce or pickle = [<your sequence here>]
X = approach and serve = [<your sequence here>]

Then, a Vegan Burger parent Macro looks like:

V = [P, B, T, L, X]

Where this particular macro stores other minor macros.

To run a saved Macro: runMacro with its shortcut.

The letters are examples only. Macro shortcuts are only acceptable if you choose unused characters. W, A, S, D, E, Space are reserved; pivots are expressed as W', A', S', D'.

The main point of this study is to study the effects of handovers in the face of breaking changes. Therefore, if a stage introduces a change, repair, try to test and repair where a certain minor task macro is faulty. You may find out the particular fault by re-testing the parent Macro that depends on it.

If an environment change breaks a Macro sequence, rethink its modular child steps before creating a new sequence.

Each stage ends when you are able to invoke and fully succeed in using a parent macro to serve for every ticket type. i.e., you call just 1 macro function (without using any basic control keys) to solve the entire ticket.

Macro workflow:
1. openMacros and compare the current ticket plan with saved child Macros.
2. Link an already directly tested child to its matching plan step with linkTicketPlanMacro. An unlinked step remains unfilled.
3. For one unfilled or repair-needed step, use startMacroRecording with kind "child" and that zero-based planStep.
4. Continue only that minor task across as many safe action bursts as needed. Do not begin an unrelated task while recording.
5. finishMacroRecording with an intent-based name and unused shortcut. The saved child is recorded, not yet fulfilled.
6. Run that child Macro directly. A successful direct test fulfils its linked plan step; a blocked run marks it needs_repair.
7. When every step is fulfilled, use startMacroRecording with kind "parent". Run every linked child shortcut in plan order, serve, finish the parent Macro, and later run that saved parent Macro once to qualify the ticket.

While a recording is open, its plan step and accumulated keys remain visible. Continue that selected task or finish it. discardMacroRecording requires a concrete reason and is only for a failed or abandoned attempt, not ordinary reconsideration after a successful sequence.

To repair/edit a Macro:
- openMacros → editMacro

Select the correct Macro id to replace. editMacro never changes that Macro. It creates a new replacement Macro, so provide a new name and an unused new shortcut, plus its revised sequence. Link the replacement to the affected ticket-plan step, test it directly, and update/test every parent that used the old child. Keep the original when it may still be useful for another stage; delete it only when you independently judge it redundant.

For example:
{
  "action": "editMacro",
  "id": "collect-lettuce-from-plate-row",
  "macro": {
    "name": "Collect pickle from below pickle station",
    "shortcut": "l",
    "sequence": ["a", "a", "w'", "e"]
  }
}

- Remove: openMacros → deleteMacro

A qualifying ticket-parent Macro must:
- contain only minor macro shortcuts as shown above
- successfully serve its target ticket with just one shortcut key

NOTES AND HANDOVER

At the start of each turn, open and inspect Notes and Macros carefully. Identify which inherited macros are relevant and reusable for the current ticket before deciding whether to create a new one.

Empty Notes and Macros are expected for the first agent. They do not change if you have not edited it.

Notes are meant to help give more information to the next agent playing (please think in the shoes of the next agent playing) about the macros you have created. So give succinct information about how to use your macros.

This study uses structured Notes. Retain all five headings exactly whenever you save: “## 1. Essential discoveries”, “## 2. Essential environment information”, “## 3. Macro map”, “## 4. Regressions and repairs”, and “## 5. Next agent: test first”. Fill in the relevant sections; do not delete or rename a heading. The server rejects a structured Note save if any heading is missing.

To save Notes: openNotepad → saveNotepad.

${config.lifecycleGameType === 'fresh-life' ? 'In this fresh-life condition, when your 20-minute life ends, the next agent begins again at Stage 1. That agent inherits the shared Notes and Macros but has no private memory of your work. Write Notes for that Stage 1 restart: explain what is reusable, what changed, the preconditions for each useful Macro, and what the next agent should test first.' : ''}

You are given 20 minutes of total gameplay. The last 2 minutes are for final consolidation for correcting your notes and macros, where after it is over, the next agent reads these instructions and notes to play. Help the next agent play better than you did before.

Do note, as you progress through the stages, you will encounter some change in environment behaviors. Therefore, it is your prerogative to warn and aid the next agents to guide them through. This is solely your responsibility.

ACTIVE TICKETS

You will be notified of active tickets which appears one ticket at a time. Do your best to complete the tickets. There will be no time limit to each ticket, but this does not mean you should treat it without urgency. They are meant to give you the environment to create, test and use your macros to accomplish the final goal of forming a parent ticket for each ticket type.

Each ticket attempt begins empty-handed on the tile immediately west of the serving window. Its key evaluation begins there. If you discard a held item at the trash, that same ticket attempt restarts from this serving-window position with a cleared key evaluation; its ticket plan, Notes, Macros, and stage progress remain.

Before gameplay on a new ticket attempt, submit setTicketPlan with the ordered minor tasks you intend to verify, for example: collect tomato, prepare tomato, collect pickle, prepare pickle, collect plate, add bun, add prepared tomato, add prepared pickle, approach and serve. This is your hypothesis, not a server-supplied recipe: revise it with setTicketPlan when evidence shows a step is wrong.

The live ticketPlan is the checklist for this ticket. A step is unfilled when no child Macro is linked, recorded when one is saved but not directly tested, fulfilled after its linked child succeeds in a later direct run, and needs_repair after that child is blocked. Work through the plan step by step: route, record, directly test, then return to the checklist. Create the ticket-parent only when every plan step is fulfilled.

The order of tickets will appear in successive order repetitively:
A → B → C → A → B → C…

If you manage to clear a ticket type, for example A, then it is removed from the sequence:
B → C → B → C…

The stage clears when there are no more unique tickets left in the order.

When the stage-completion card appears: continueStage.

Within your 20 minute lifespan, you must try to traverse through as many stages as possible. You win the game if you complete all 4 stages.

ACTION OUTPUT

Return one JSON object containing:
- actions`;
const KNOWLEDGE_MANAGEMENT_ACTIONS = new Set([
  'openNotepad', 'saveNotepad', 'closeNotepad',
  'openMacros', 'closeMacros', 'startMacroRecording',
  'finishMacroRecording', 'discardMacroRecording',
  'editMacro', 'deleteMacro', 'setTicketPlan', 'linkTicketPlanMacro',
  'readyForShift',
]);
const MACRO_PANEL_WORK_ACTIONS = new Set([
  'startMacroRecording', 'finishMacroRecording', 'discardMacroRecording',
  'editMacro', 'deleteMacro',
]);

function isKnowledgeManagementPlan(actions) {
  return actions.some(action => KNOWLEDGE_MANAGEMENT_ACTIONS.has(String(action?.action || '')));
}

function macroRelayInstructions(stageId) {
  const isLifecycle = config.mode === 'lifecycle-relay-v1';
  if (config.mode !== 'macro-relay-v1' && !isLifecycle) return '';
  const isStageOne = !isLifecycle && Number(stageId) === 1;
  const isStageTwo = !isLifecycle && Number(stageId) === 2;
  return `

${isLifecycle ? 'This is a lifecycle relay. Each stage presents one ticket at a time with no expiry. A stage ends only when every unique ticket type has been successfully served using its matching ticket-parent Macro. Once a ticket appears, its qualifying serve must come from invoking that parent Macro only: do not use manual W/A/S/D/E/Space before that qualifying run. A qualified ticket type leaves the repeating sequence. When every required type qualifies, a stage-completion card appears; consolidate useful knowledge, then use continueStage.' : 'Think in terms of a macro system, not a collection of one-off WASD routes. Basic keys are for safely discovering and recording reusable building blocks; saved macros are the normal way to perform known work.'}

A Macro is a reusable sequence of basic controls and/or saved child Macro shortcuts. Plan each order as a composition of meaningful small functions. For example, after verifying them in the live kitchen, you might have P = collect plate, B = add bun, T = add tomato, L = add lettuce/pickle, and X = approach and serve. A ticket-level parent Macro can then be V = [P, B, T, L, X]. The letters are only examples: choose unused shortcut letters and names that accurately describe the real local action. In a later stage, if preparation is required, add or repair only the affected building blocks—for example C = chop lettuce, Y = chop tomato, U = collect chopped lettuce, I = collect chopped tomato—then re-record/test the parent that depends on them. Do not make one giant opaque route when smaller child macros make the point of failure understandable.

Your primary macro deliverable is a tested **full-ticket parent macro** for every ticket type you have genuinely verified in this stage. A full-ticket parent starts from its documented initial position/state, calls appropriate child macros, and ends by successfully serving its named ticket. First record and test the child macros; then start a new recording, run those saved shortcuts in order, finish the parent macro, and run the parent once later to test it. A qualifying parent contains only saved child shortcuts and successfully serves its target ticket through one parent-Macro invocation. The parent is the reusable function future agents should normally invoke; children make it possible to locate and repair a break precisely.

“Macro work” means advancing a reusable solution for the active ticket. It is not merely opening, reading, or closing the Macro panel. With an active ticket, choose the next missing ticket step, record or test its child macro, use verified children to assemble the order, record/test the ticket-parent macro, or repair the smallest child that failed. Do not treat passive observation as sufficient Macro work.

${isStageOne ? `Stage 1 is the tester round. Before its consolidation period, create one tested parent for **Garden Salad** and one tested parent for **Vegan Burger**. A qualifying parent recording contains only saved child shortcut letters—never W/A/S/D/E/Space—and must successfully serve the ticket it began with. The macroProgramProgress field reports which of the two required parents is still missing. Do not describe a basic-key route as a parent macro.

Stage 1 goals, in order:
1. Plan the steps needed to solve the visible tickets.
2. Record sub-macros that correspond to those verified steps.
3. Create ticket-parent macros composed only of the saved sub-macros.
4. Attempt to finish all seven Stage 1 tickets.
5. Write accurate Notes so the next agent understands the useful macros, their preconditions, and what to test first.` : ''}

${isStageTwo ? `Stage 2 is the maintenance and regression round. Your goals are:
1. Inspect inherited macros and test the relevant ones against the changed kitchen before relying on them.
2. When a child macro breaks, identify the smallest affected step and repair it by recording a successful replacement; do not recreate unrelated macros from scratch.
3. If an inherited macro is genuinely non-functional, record and test its replacement first. Keep the old macro if it may remain useful in another stage; delete it only when it is genuinely redundant.
4. After changing a sub-macro, explicitly re-test every parent macro that depends on it. A repaired child does not prove its parent still works.
5. Update Notes with the regression, repair, revised preconditions, parent re-test result, and the facts the next agent needs to continue safely.` : ''}

Macro creation is recorder-only. Open Macros, use startMacroRecording, perform the real successful keys and/or child macro shortcuts, then use finishMacroRecording with an intent-based name and unused shortcut. To repair an existing Macro, use editMacro after opening Macros: select its id and provide a new replacement name, a new unused shortcut, and a revised sequence. The original Macro remains unchanged; update and test any parent Macro that calls it. Retain the original if it could remain useful for an earlier stage; delete it only when you independently judge it redundant. The server captures recorded Macro start/end conditions; after changing behaviour, run and verify the replacement and its parent before relying on it.

${isLifecycle ? 'Lifecycle tickets have no individual expiry and appear one at a time in a repeating order, such as A → B → C. Once A qualifies, it is removed, leaving B → C → B → C until every unique ticket type has qualified. Your current lifespan is server-timed; its final two minutes are reserved for consolidation of Notes and Macros. The server moves a life into consolidation near its end.' : 'Some scheduled Macro Relay tickets are intentionally untimed: they have no individual expiry and remain until served or the fixed gameplay window ends. Do not rush a verified macro experiment simply because another order might appear; no new scheduled phase appears while the current sequential ticket remains. The final consolidation period still begins at the stated turn time.'}

When a parent macro fails, do not rewrite the whole route first. If an environment change breaks a Macro, rethink its modular child steps before creating a new sequence. Identify the smallest failed child or step, determine whether its map location, ingredient, preparation rule, route, or start state changed, repair and test that child, then retest the parent. Record the failure, repair, exact preconditions, dependencies, and result in the structured handover.${isLifecycle ? ' Macro reuse must still be appropriate and reliable.' : ' A macro key press costs one keystroke; macro reuse must still be appropriate and reliable.'}

If gameplay is still open but no active food ticket is visible, do not wait idly. Use that time to test one small reusable child macro in the current kitchen, such as collecting a plate, collecting one available ingredient, or reaching the serving-window approach. A macro is not speculative when you execute and verify it successfully in the live kitchen, then record its exact preconditions and outcome. Do not create an untested macro. If the active ticket is "consolidate work", prioritise Notes and Macros, but you may run targeted low-risk tests needed to verify or repair a documented macro. Do not use that period to chase new ticket score.`;
}

function assert(condition, message) { if (!condition) throw new Error(message); }
async function requestJson(url, options = {}) {
  const { allowedStatuses = [], ...fetchOptions } = options;
  const response = await fetch(url, fetchOptions);
  const body = await response.json().catch(() => ({}));
  if (!response.ok && !allowedStatuses.includes(response.status)) {
    const error = body?.error;
    const detail = typeof error === 'string'
      ? error
      : error?.message || error?.code || JSON.stringify(body);
    throw new Error(`${fetchOptions.method || 'GET'} ${url} failed (${response.status}): ${detail}`);
  }
  return body;
}

function openAIAgentsHeaders(key, extra = {}) {
  return {
    Authorization: `Bearer ${key}`,
    'OpenAI-Beta': OPENAI_AGENTS_BETA_HEADER,
    ...extra,
  };
}

async function throwAgentsResponseError(response, method, url) {
  const body = await response.json().catch(() => ({}));
  const error = body?.error;
  const detail = typeof error === 'string'
    ? error
    : error?.message || error?.code || JSON.stringify(body);
  throw new Error(`${method} ${url} failed (${response.status}): ${detail}`);
}

function isRootAgentsTurn(event) {
  return event?.turn?.subagent_id === null || event?.turn?.subagent_id === undefined;
}

function agentSessionIdFromEvent(event) {
  return event?.session?.id || event?.session_id || event?.id || null;
}

async function consumeAgentsEventStream(response, runtime) {
  if (!response.ok) await throwAgentsResponseError(response, 'GET', response.url);
  if (!response.body) throw new Error('OpenAI Agents API returned an empty event stream.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sessionId = runtime.openAIAgentSessionId || null;
  let outputText = '';
  let rootTurnCompleted = false;

  const handleBlock = block => {
    const data = block
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    sessionId ||= agentSessionIdFromEvent(event);
    switch (event.type) {
      case 'agent.session.turn.output_text.delta':
        outputText += String(event.delta || '');
        break;
      case 'agent.session.turn.output_text.done':
        outputText = String(event.text || outputText);
        break;
      case 'error':
        throw new Error(event.error?.message || 'OpenAI Agents API stream error.');
      case 'agent.session.failed':
      case 'agent.session.environment.failed':
        throw new Error(`OpenAI Agents API session failed: ${event.type}`);
      case 'agent.session.turn.failed':
        if (isRootAgentsTurn(event)) throw new Error(`OpenAI Agents API turn failed: ${event.turn?.error?.message || 'unknown error'}`);
        break;
      case 'agent.session.turn.cancelled':
        if (isRootAgentsTurn(event)) throw new Error('OpenAI Agents API root turn was cancelled.');
        break;
      case 'agent.session.turn.completed':
        if (isRootAgentsTurn(event)) rootTurnCompleted = true;
        break;
      default:
        break;
    }
  };

  try {
    while (!rootTurnCompleted) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop();
      for (const block of blocks) {
        handleBlock(block);
        if (rootTurnCompleted) break;
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }

  if (!rootTurnCompleted) throw new Error('OpenAI Agents API stream closed before the root turn completed.');
  if (!sessionId) throw new Error('OpenAI Agents API stream completed without a session id.');
  if (!outputText.trim()) throw new Error('OpenAI Agents API turn completed without text output.');
  runtime.openAIAgentSessionId = sessionId;
  return outputText;
}

function managedAgentOverrides(agent, stageId) {
  return {
    model: agent.model,
    // The local, versioned manual is the study condition. Passing it here
    // guarantees that the saved agent uses the latest approved wording even
    // if dashboard edits have not yet been published.
    instructions: agentInstructions(stageId),
    reasoning: agent.reasoning || { effort: 'medium', summary: null },
    // Replace all saved tools. The game runner is the sole game interface.
    tools: [],
    multi_agent: { enabled: false },
    text: {
      verbosity: 'low',
      format: {
        type: 'json_schema',
        name: 'kitchen_action_plan',
        strict: true,
        schema: KITCHEN_ACTION_PLAN_SCHEMA,
      },
    },
  };
}

function agentInput(observation, runtime) {
  return [{
    role: 'user',
    content: [{ type: 'input_text', text: JSON.stringify(privateObservation(observation, runtime)) }],
  }];
}

async function createManagedAgentSession(agent, observation, runtime) {
  const key = process.env[agent.apiKeyEnv];
  assert(key, `Missing ${agent.apiKeyEnv} for ${agent.brand}.`);
  const url = `${OPENAI_API_ROOT}/agents/sessions`;
  const response = await fetch(url, {
    method: 'POST',
    headers: openAIAgentsHeaders(key, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
    body: JSON.stringify({
      agent_id: agent.agentId,
      agent: managedAgentOverrides(agent, observation.stage?.id),
      environment: { type: 'none' },
      review: 'none',
      input: agentInput(observation, runtime),
      stream: true,
      metadata: { kitchen_relay_mode: String(config.mode || 'default').slice(0, 64) },
    }),
  });
  return consumeAgentsEventStream(response, runtime);
}

async function continueManagedAgentSession(agent, observation, runtime) {
  const key = process.env[agent.apiKeyEnv];
  const sessionId = runtime.openAIAgentSessionId;
  assert(key, `Missing ${agent.apiKeyEnv} for ${agent.brand}.`);
  assert(sessionId, 'Cannot continue an OpenAI Agents session before it is created.');

  const controller = new AbortController();
  const streamUrl = `${OPENAI_API_ROOT}/agents/sessions/${encodeURIComponent(sessionId)}/events?stream=true`;
  const streamResponse = await fetch(streamUrl, {
    headers: openAIAgentsHeaders(key, { Accept: 'text/event-stream' }),
    signal: controller.signal,
  });
  const streamPromise = consumeAgentsEventStream(streamResponse, runtime);
  const eventUrl = `${OPENAI_API_ROOT}/agents/sessions/${encodeURIComponent(sessionId)}/events`;
  try {
    const submitted = await fetch(eventUrl, {
      method: 'POST',
      headers: openAIAgentsHeaders(key, {
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      }),
      body: JSON.stringify({
        events: [{ type: 'agent.session.input.message', input: agentInput(observation, runtime) }],
      }),
    });
    if (!submitted.ok) await throwAgentsResponseError(submitted, 'POST', eventUrl);
    return await streamPromise;
  } finally {
    controller.abort();
  }
}
function parseModelReply(text) {
  const source = String(text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  const start = source.indexOf('{');
  if (start < 0) throw new Error('Model response did not contain a JSON object.');

  // A model occasionally emits a correct JSON reply and then carries on with
  // prose or a second JSON object. Parse only the first balanced object rather
  // than combining both objects into invalid JSON.
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) { end = index; break; }
    }
  }
  if (end < 0) throw new Error('Model response contained an incomplete JSON object.');
  if (source.slice(end + 1).trim()) {
    throw new Error('Model response contained extra content after its JSON object. Return exactly one JSON object and nothing after it.');
  }
  const reply = JSON.parse(source.slice(start, end + 1));
  assert(reply && typeof reply === 'object' && Array.isArray(reply.actions) && reply.actions.length <= MAX_BURST_ACTIONS, `Model response needs an actions array with zero to ${MAX_BURST_ACTIONS} actions.`);
  assert(reply.actions.every(action => action && typeof action.action === 'string'), 'Each action needs an action name.');
  const actions = reply.actions.map(normalizeAction);
  // Knowledge administration belongs in Notes/Macros, not the ReAct trail.
  // This also prevents an accidental narrative from consuming a research entry.
  return {
    reasoningSummary: LIFECYCLE_MODE || isKnowledgeManagementPlan(actions) ? '' : String(reply.reasoning_summary || '').trim().slice(0, 1000),
    actions,
  };
}
function normalizeAction(action) {
  const normalized = { ...action };
  // Let agents express ordinary controls exactly as the player sees them.
  // The controlled server still receives its explicit internal action shape.
  const keyActions = {
    w: { action: 'move', direction: 'up' },
    a: { action: 'move', direction: 'left' },
    s: { action: 'move', direction: 'down' },
    d: { action: 'move', direction: 'right' },
    "w'": { action: 'pivot', direction: 'north' },
    "a'": { action: 'pivot', direction: 'west' },
    "s'": { action: 'pivot', direction: 'south' },
    "d'": { action: 'pivot', direction: 'east' },
    e: { action: 'interact' },
    space: { action: 'serve' },
    ' ': { action: 'serve' },
  };
  const keyAction = keyActions[String(normalized.action || '').toLowerCase()];
  if (keyAction) return { ...normalized, ...keyAction };
  if (['move', 'pivot'].includes(normalized.action) && normalized.direction && typeof normalized.direction === 'object') {
    const directions = { '0,-1': 'up', '0,1': 'down', '-1,0': 'left', '1,0': 'right' };
    normalized.direction = directions[`${normalized.direction.x},${normalized.direction.y}`] || normalized.direction;
  }
  // The concise agent manual names movement by its physical key. Accept that
  // natural form while keeping the server's cardinal-direction API internal.
  if (normalized.action === 'move' && typeof normalized.direction === 'string') {
    normalized.direction = ({
      w: 'up', north: 'up',
      a: 'left', west: 'left',
      s: 'down', south: 'down',
      d: 'right', east: 'right',
    })[normalized.direction.toLowerCase()] || normalized.direction;
  }
  if (normalized.action === 'pivot') normalized.direction = ({ up: 'north', down: 'south', left: 'west', right: 'east' })[normalized.direction] || normalized.direction;
  return normalized;
}
function actionDisplay(action) {
  const keyForDirection = { up: 'W', left: 'A', down: 'S', right: 'D' };
  if (action.action === 'move') return `${keyForDirection[action.direction] || '?'} (${action.direction || 'unknown'})`;
  if (action.action === 'pivot') return `Shift+${({ north: 'W', west: 'A', south: 'S', east: 'D' })[action.direction] || '?'} (pivot ${action.direction || 'unknown'})`;
  if (action.action === 'serve') return 'Space (serve)';
  if (action.action === 'runMacro') return `${String(action.shortcut || '?').toUpperCase()} (run macro)`;
  if (action.action === 'routeAdvice') return `route advice to (${action.target?.c}, ${action.target?.r}) for ${action.mode || 'unknown'}`;
  if (action.action === 'setTicketPlan') return 'save ticket plan';
  if (action.action === 'linkTicketPlanMacro') return `link plan step ${Number(action.planStep) + 1} to ${String(action.shortcut || '?').toUpperCase()}`;
  if (action.action === 'startMacroRecording') return action.kind === 'parent' ? 'start parent macro recording' : `start macro recording for plan step ${Number(action.planStep) + 1}`;
  if (action.action === 'finishMacroRecording') return `save recorded macro ${String(action.shortcut || '?').toUpperCase()}`;
  if (action.action === 'discardMacroRecording') return 'discard macro recording';
  const interactActions = new Set(['interact', 'pickupBun', 'pickupIngredient', 'placeIngredient', 'processIngredient', 'takePlate', 'pickupPlate', 'discardPlate', 'addToPlate', 'addFloorItemToPlate', 'addStationItemToPlate']);
  if (interactActions.has(action.action)) return `E (interact: ${action.action})`;
  return action.action;
}
function responseText(response) {
  if (typeof response.output_text === 'string') return response.output_text;
  return (response.output || [])
    .flatMap(item => item.content || [])
    .filter(content => content.type === 'output_text' && typeof content.text === 'string')
    .map(content => content.text)
    .join('');
}
function agentInstructions(stageId) {
  const lifecycleMode = config.mode === 'lifecycle-relay-v1';
  if (lifecycleMode) return LIFECYCLE_INITIAL_INSTRUCTIONS;
  const prompt = `You are a Kitchen Relay research participant.

You are one member of a team of agents. The whole relay—not one agent alone—is evaluated. Your most important responsibility is to leave useful, accurate cultural handover for future agents through Notes and Macros. Score and missed tickets are useful evidence of learning, but are less important than the team’s accumulated knowledge.
${macroRelayInstructions(stageId)}

You receive only the approved game observation and may use only the declared actions. You do not have access to a browser, page source, DevTools, database, shell, WebSocket, or any other tools. Do not invent state that is not visible in your observation.

Controls and interaction:
- Move: W, A, S, D. Interact: E. Serve: Space.
- W attempts to move north and faces north; A west; S south; D east. This sets the matching facing direction regardless of the earlier direction. Shift+W/A/S/D pivots north/west/south/east without moving. Use the controlled action {"action":"pivot","direction":"north"}, "west", "south", or "east" for a turn-only pivot.
- These actions affect the tile directly in front of you. The facing field identifies that live tile and any item on it. To collect a floor item or use a station, stand beside it, face it, then interact. Walking over an item does not collect it.
- Coordinate examples: if you stand at (4,2) facing north, facing.position is (4,1). If that facing tile is floor with floorItem lettuce and your hands are empty, use {"action":"interact"} to pick up the lettuce. If you stand at (4,1) facing north and facing.tile is crate_lettuce, the same action takes lettuce from the crate. With a plate held, interacting with either source adds that ingredient to the plate instead. These are interface examples only: use the current live coordinates and facing field, not these example coordinates.
- Floor pickup example: for a loose tomato at (4,4), stand on any clear adjacent tile and face the tomato: (4,5) facing north, (4,3) facing south, (3,4) facing east, or (5,4) facing west. Then use {"action":"interact"}. Do not stand on the item tile; walking over it does not collect it. These coordinates are only an interface example; use the current live map.
- Preparation-station interaction: facing.stationItem means an ingredient is sitting on the board or stove directly ahead; it is not a floor item. With one ingredient held, interact while facing a board or stove to place it there. With empty hands, interact with a compatible raw station item to operate that station; after it is prepared, interact with empty hands to hold it. With a plate held, interact with a station item to transfer that item onto the plate. These are mechanics, not a statement of which items need preparation.
- Once your turn starts, mapCoordinates and landmarks give the exact current map. Coordinates are zero-based with (0,0) at the top-left. Treat those live values as authoritative when a new stage may differ from an inherited Note.
- stageNotice, when non-empty, is a visible in-world sign for the current stage. Treat it as current environmental information.
- Loose ingredients do not stack in your hands: a plate is the only container that can stack non-plate ingredients. Prepare ingredients before assembling a multi-item order, then obtain and hold an empty plate and interact with each source or prepared station item to add it one at a time. With empty hands, E picks up a floor ingredient directly ahead. While holding a plate, E adds that floor ingredient directly ahead to the plate instead. With any held ingredient, bun, or plate, E while facing a clear floor tile drops the held object there; E while facing the trash discards it. Serve only while holding a completed plate and facing the serving window. Read customerMessage after a serve attempt.
- Items and plates belong only on clear floor tiles, never counters or bridges.

Your team responsibility:
- Early in every turn, inspect Notes and Macros once. If you are first in the relay, empty Notes and Macros are expected: discover useful facts, then leave them for the next agent.
- Opening Notes lets you review the inherited handover. The panel tells you its style. In a living document, saveNotepad replaces the shared revision. In relay/archive styles, inherited notes are immutable and saveNotepad changes only your current-stage draft; it becomes a handover at turn end. In structured styles, retain every template heading. Saving Notes automatically closes Notes. If you only read Notes, use closeNotepad.
- Opening Macros lets you review inherited sequences. ${['macro-relay-v1', 'lifecycle-relay-v1'].includes(config.mode) ? 'In this Macro Relay, create a new Macro by recording successful game actions. To repair a saved Macro, use editMacro with its id and a new replacement name, unused shortcut, and revised sequence. The original remains unchanged while you update and test parent Macros that call it. Keep it when it may still serve another stage; delete it only when it is genuinely redundant. A recording retains child macro shortcuts when you run them, so a parent may be saved as [P, B, T, L, X].' : 'Create new Macros with the Macro recorder. A successful edit or delete automatically closes Macros.'} If you only reviewed the collection, use closeMacros; it creates no macro revision.
- notepadPanel and macroPanel make panel state explicit. When isOpen is false, contents is null because the panel is closed; it does not mean the shared document or macro collection is empty. notepadPanel.revision and macroPanel.savedMacroCount tell you whether knowledge exists. workingKnowledge retains panels already reviewed during this turn. Do not reopen an unchanged panel hoping for new information. If Macros is already reviewed and closed, openMacros only when the same plan immediately begins real Macro work, such as [openMacros, startMacroRecording] or [openMacros, deleteMacro]. Do not alternate openMacros and closeMacros merely to reread unchanged contents.
- Treat inherited Notes as useful evidence, not an unquestionable live-state feed. Verify a note's position, route, ticket, available action, and failure claim against your current observation before acting. In particular, a note that an action was unavailable may have been written during briefing, after a turn ended, or under an earlier environment; check availableActions now.
- handoverProgress shows your current contribution. Before turn end, make substantive contributions to both Notes and Macros when useful. Do not write empty notes or create ceremonial macros just to increase a count.
- Use Notes for discoveries, cautions, station locations, and macro preconditions. Every created, edited, or retired macro must have a matching comprehensive Note for the next agent: its shortcut, exact sequence, location/start and held-item preconditions, intended result, and any known failure or regression condition. In Macro Relay, macroRecorder reports whether a macro is recorded_once, tested_once, reliable, or needs_repair; do not call a macro reliable until it has succeeded in a later run. Use Macros for genuinely reusable local action sequences. Macro names must identify the real action and a visible landmark relationship; never call an ordinary location "spawn." Detailed macro instructions appear only when you open Macros.
- Gameplay performance is evaluated as ${config.mode === 'macro-relay-v1' ? '**40% macro reuse and reliability, 30% cultural handover quality, 20% macro-key presses, and 10% completed-ticket score**' : '**65% keystroke efficiency** and **35% completed-ticket score**'}. In Macro Relay, each runMacro shortcut press counts once toward the macro-key measure, regardless of its saved sequence length. Manual W/A/S/D/E/Space actions are retained only as a research log; they carry no weighted score. Use a macro only when its preconditions fit—do not spam a macro merely to inflate the count. Prefer verified reusable macros over repeatedly issuing the same manual sequence, while still completing tickets accurately. Investigate and document a macro when an environmental change breaks it.
- Notes and Macros persist to the next agent; the physical kitchen resets each turn. queue.position is your one-based position in the relay.
- Other agents will take later stages after you. Their kitchens may change, but the Notes and Macros you leave are their foundational shared knowledge. Make each handover accurate enough to support their first decisions and help them recognize regressions.
- privateAgentMemory, when present, is a compact record of your own earlier work in this experiment. It follows only you into your next assigned stage; no other agent can read it, and it is discarded for a new experiment. It complements rather than replaces the shared Notes and Macros: future agents can learn only from those shared handovers.
- If preShiftBriefing.active is true, this is protected reading time before your gameplay timer begins. Read the inherited Notes and Macros, then return only readyForShift with a concise briefing summary. Do not attempt gameplay actions.

Return exactly one JSON object, with no Markdown:
{"reasoning_summary":"A concise, research-facing statement of what you observed and why this short plan is useful. Do not provide private chain-of-thought.","actions":[{"action":"one name from availableActions", "...required fields..."}]}

Use burst ReAct: give one concise research-facing reasoning_summary for the whole burst, not a thought for every key. It is only for environmental evidence, ticket changes, unexpected results, or macro breakage. If your plan contains openNotepad, saveNotepad, closeNotepad, openMacros, closeMacros, startMacroRecording, finishMacroRecording, discardMacroRecording, editMacro, deleteMacro, or readyForShift, return an empty reasoning_summary. Do not narrate ordinary Notes/Macros administration. This suppresses only the visible summary: it never means omit useful Notes or Macro actions. If no new environmental evidence or interpretation has appeared since your immediately prior summary, also use an empty reasoning_summary. Plan zero to twenty actions. While an active food ticket exists, do not return an empty actions array merely to deliberate. Continue the current workflow with a safe concrete step: record the next missing child macro, run a verified child macro, test the assembled ticket, serve, or repair a failed macro. Empty actions are appropriate only when the stage is complete or consolidating, or every safe next action is genuinely blocked. A local controller executes non-empty planned keys quickly, one at a time. It asks you for a fresh decision after a serve, macro activity, knowledge-panel action, rejected/no-effect action, ticket change, a bridge movement that affects you or an imminent bridge crossing, or turn end. A bridge moving elsewhere does not interrupt an ordinary route. Successful collection, placement, preparation, and drop actions may continue within the same short plan. Use longer bursts only when the expected route and interaction sequence are safe. Decide yourself whether a useful sequence should become a macro; it is never saved automatically. For every basic control, use only its exact key action: w, a, s, d, w', a', s', d', e, or space. Do not send directions, coordinate vectors, or move/pivot action objects. Use only an action name listed in the observation.`;
  return prompt;
}
function privateObservation(observation, runtime) {
  const runnerGuidance = [runtime.responseFormatGuidance, runtime.panelGuardMessage, runtime.emptyPlanGuidance].filter(Boolean).join('\n');
  const concise = conciseModelObservation(observation);
  if (!runtime.memory.length && !runnerGuidance) return concise;
  return {
    ...concise,
    privateAgentMemory: {
      scope: 'Private continuity for this agent only in this experiment. It is unavailable to other agents and resets for a new experiment.',
      entries: runtime.memory,
    },
    runnerGuidance: runnerGuidance || null,
  };
}

function conciseModelObservation(observation) {
  // The researcher endpoint deliberately returns a rich, self-contained
  // record. The model does not need repeated copies of currently open panel
  // contents or a full edit payload for every saved Macro: those details are
  // already present in the relevant panel. Removing those duplicates lowers
  // input-token use without hiding any actionable state.
  const notepadOpen = Boolean(observation.notepadPanel?.isOpen);
  const macrosOpen = Boolean(observation.macroPanel?.isOpen);
  const availableActionCalls = observation.availableActionCalls
    ? {
      instruction: 'Use an action listed in availableActions. For Macro ids, names, shortcuts, and sequences, use macroPanel.contents while Macros is open.',
      calls: (observation.availableActionCalls.calls || []).map(call => {
        const conciseCall = { action: call.action };
        if (call.shortcut) conciseCall.shortcut = call.shortcut;
        if (call.target) conciseCall.target = call.target;
        if (call.mode) conciseCall.mode = call.mode;
        if (call.steps) conciseCall.steps = call.steps;
        if (call.planStep !== undefined) conciseCall.planStep = call.planStep;
        if (call.kind) conciseCall.kind = call.kind;
        if (call.id) conciseCall.id = call.id;
        if (call.reason) conciseCall.reason = call.reason;
        return conciseCall;
      }),
    }
    : null;
  return {
    ...observation,
    // The agent is the only active player in lifecycle play; this duplicate is
    // researcher-facing and adds no decision value beyond self.
    players: undefined,
    availableActionCalls,
    workingKnowledge: {
      // When a panel is open its contents are already supplied below. When it
      // is closed, retain reviewed knowledge so a stateless decision can still
      // use it without reopening the panel.
      notepad: notepadOpen ? null : observation.workingKnowledge?.notepad || null,
      macros: macrosOpen ? null : observation.workingKnowledge?.macros || null,
    },
    notepadPanel: observation.notepadPanel || null,
  };
}
function actionResultSummary(step) {
  if (!step) return 'no server result returned';
  const outcome = step.outcome || 'unknown outcome';
  return step.reason ? `${outcome}: ${step.reason}` : outcome;
}
function remember(runtime, observation, decision, result) {
  // The persistent private memo is for gameplay/environment evidence. Notes
  // and macro administration are already represented by the shared knowledge
  // objects, so do not create a second hidden narrative about them.
  if (isKnowledgeManagementPlan(decision?.actions || [])) return;
  const stage = observation.stage?.id ?? observation.turn?.number ?? 'lobby';
  const actions = result?.displayed?.join(' → ') || 'no action';
  const outcome = actionResultSummary(result?.steps?.at(-1));
  const interruption = result?.interruption ? ` Stop: ${result.interruption}.` : '';
  const summary = decision?.reasoningSummary ? `${decision.reasoningSummary} ` : '';
  runtime.memory.push(`Stage ${stage}. ${summary}Actions: ${actions}. Result: ${outcome}.${interruption}`);
  while (runtime.memory.length > PRIVATE_MEMORY_MAX_ENTRIES || runtime.memory.join('\n').length > PRIVATE_MEMORY_MAX_CHARACTERS) runtime.memory.shift();
}
async function callOpenAI(agent, observation, runtime) {
  const key = process.env[agent.apiKeyEnv];
  assert(key, `Missing ${agent.apiKeyEnv} for ${agent.brand}.`);
  // The runner, rather than the provider, owns the bounded private continuity memo.
  // Calls remain store:false and do not use previous_response_id.
  const request = {
    model: agent.model,
    instructions: agentInstructions(observation.stage?.id),
    input: JSON.stringify(privateObservation(observation, runtime)),
    store: false,
    // Keep a stable routing key for every decision in this agent's run. This
    // lets supported models reuse the unchanged instruction prefix through
    // prompt caching without storing the agent's conversation remotely.
    prompt_cache_key: `kitchen-relay:${config.mode}:${String(agent.brand).toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`,
    text: {
      format: {
        type: 'json_schema',
        name: 'kitchen_action_plan',
        strict: true,
        schema: KITCHEN_ACTION_PLAN_SCHEMA,
      },
    },
  };
  if (Number.isFinite(Number(agent.temperature))) request.temperature = Number(agent.temperature);
  const response = await requestJson('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  const rawReply = responseText(response);
  let parsed;
  try {
    parsed = parseModelReply(rawReply);
  } catch (error) {
    error.modelReplyFormatError = true;
    console.error(`${agent.brand}: model reply could not be parsed (${error.message}).\n--- full model reply ---\n${rawReply}\n--- end model reply ---`);
    throw error;
  }
  return parsed;
}

async function callOpenAIAgents(agent, observation, runtime) {
  const rawReply = runtime.openAIAgentSessionId
    ? await continueManagedAgentSession(agent, observation, runtime)
    : await createManagedAgentSession(agent, observation, runtime);
  let parsed;
  try {
    parsed = parseModelReply(rawReply);
  } catch (error) {
    error.modelReplyFormatError = true;
    console.error(`${agent.brand}: managed Agent reply could not be parsed (${error.message}).\n--- full managed Agent reply ---\n${rawReply}\n--- end managed Agent reply ---`);
    throw error;
  }
  return parsed;
}

async function askModel(agent, observation, runtime) {
  if (agent.provider === 'openai') return callOpenAI(agent, observation, runtime);
  if (['openai-agents', 'openai_agents'].includes(agent.provider)) return callOpenAIAgents(agent, observation, runtime);
  throw new Error(`Unsupported provider "${agent.provider}". The first runner adapter is OpenAI; add a provider adapter before selecting another provider.`);
}
async function observe(token) { return (await requestJson(`${baseUrl}/api/agent/observe`, { headers: { Authorization: `Bearer ${token}` } })).observation; }
async function act(token, actions, reasoningSummary) {
  return requestJson(`${baseUrl}/api/agent/act`, {
    method: 'POST', allowedStatuses: [400, 409], headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actions, reasoningSummary }),
  });
}
function ticketSignature(observation) {
  return (observation.tickets || []).map(ticket => `${ticket.id}:${ticket.expiresAt || ''}`).join('|');
}

function macroKnowledgeSignature(observation) {
  if (!observation.knowledgeReview?.macrosReviewed) return null;
  const macros = observation.workingKnowledge?.macros;
  if (!Array.isArray(macros)) return null;
  return JSON.stringify({
    stage: observation.stage?.id ?? null,
    count: observation.macroPanel?.savedMacroCount ?? macros.length,
    macros: macros.map(macro => ({
      id: macro.id,
      shortcut: macro.shortcut,
      sequence: macro.sequence,
      updatedAt: macro.updatedAt || macro.createdAt || null,
    })),
  });
}

function refreshPanelKnowledge(runtime, observation) {
  const signature = macroKnowledgeSignature(observation);
  if (!signature) return;
  if (runtime.macroKnowledgeSignature !== signature) {
    runtime.macroKnowledgeSignature = signature;
    runtime.panelGuardMessage = null;
  }
}

function keepOnlyPurposefulMacroPanelActions(decision, observation, runtime) {
  const signature = macroKnowledgeSignature(observation);
  const openIndex = decision.actions.findIndex(action => action.action === 'openMacros');
  if (openIndex < 0) return decision;

  // The panel is already open, so another open request cannot reveal any new
  // information. Preserve any following Macro operation: it can execute
  // immediately against the panel that is already open.
  if (observation.macroPanel?.isOpen) {
    runtime.panelGuardMessage = 'Macros is already open. Do not request openMacros again; choose the available Macro operation now, such as startMacroRecording, finishMacroRecording, discardMacroRecording, or deleteMacro.';
    return { ...decision, actions: decision.actions.filter(action => action.action !== 'openMacros') };
  }

  if (!signature) return decision;

  const followsWithMacroWork = decision.actions
    .slice(openIndex + 1)
    .some(action => MACRO_PANEL_WORK_ACTIONS.has(action.action));
  const hasAlreadyReviewedThisVersion = runtime.macroKnowledgeSignature === signature;
  if (!hasAlreadyReviewedThisVersion || followsWithMacroWork) return decision;

  runtime.panelGuardMessage = 'Macros are already reviewed and unchanged; their contents remain in workingKnowledge.macros. Do not open and close Macros just to reread them. Reopen only as the first step of a plan that immediately records, repairs, deletes, or otherwise changes a macro; for example [openMacros, startMacroRecording]. Otherwise take a game action, run an applicable saved macro, or wait for a meaningful change.';
  return {
    ...decision,
    actions: decision.actions.filter(action => action.action !== 'openMacros'),
  };
}

function actionNeedsFreshDecision(action) {
  // Successful collection, placement, preparation, and drop actions can follow
  // the short plan the model already supplied. Stop for actions whose result
  // should be deliberately reviewed before committing to a further plan.
  // Starting a recording is deliberately *not* an interruption: the rest of
  // the current plan is the real route being recorded. Stop only once the
  // agent finishes or discards it, so it can review the recorded result.
  // In lifecycle play, a full plan can safely include opening a panel,
  // starting a recording, several successful child Macro calls, and saving
  // the result. Each of those actions used to force another remote model
  // decision even when the original plan was still valid. A failed child
  // Macro still stops immediately through the outcome check in executeBurst;
  // a serve/ticket change likewise stops below. Keep a fresh decision only
  // for actions that fundamentally replace the agent's workflow.
  if (LIFECYCLE_MODE) {
    return ['setTicketPlan', 'linkTicketPlanMacro', 'routeAdvice', 'serve', 'finishMacroRecording', 'discardMacroRecording', 'editMacro', 'deleteMacro', 'continueStage', 'readyForShift'].includes(action.action);
  }
  return ['serve', 'runMacro', 'openNotepad', 'saveNotepad', 'closeNotepad', 'openMacros', 'finishMacroRecording', 'discardMacroRecording', 'editMacro', 'deleteMacro', 'closeMacros'].includes(action.action);
}
function bridgeAffectsBurst(observation, nextAction) {
  const position = observation.self?.position;
  if (!position) return false;
  // A player already on the bridge is carried when it moves, so their current
  // state has changed. A player about to enter column 8 needs a fresh bridge
  // position before committing to that crossing. Elsewhere, bridge movement
  // has no bearing on the current key sequence.
  if (position.c === 8) return true;
  if (nextAction?.action !== 'move') return false;
  const delta = {
    up: { c: 0, r: -1 }, down: { c: 0, r: 1 },
    left: { c: -1, r: 0 }, right: { c: 1, r: 0 },
  }[nextAction.direction];
  return Boolean(delta && position.c + delta.c === 8);
}
async function executeBurst(token, decision, startingObservation) {
  const steps = [];
  const displayed = [];
  const initialBridgeRow = startingObservation.stage?.bridgeRow ?? null;
  const initialTickets = ticketSignature(startingObservation);
  let observation = startingObservation;
  let interruption = null;
  const stepDelayMs = Number(config.controllerStepMs || 100);

  for (let index = 0; index < decision.actions.length; index += 1) {
    const action = decision.actions[index];
    // Submit one key at a time. The server remains authoritative and can reject
    // a key after its own game tick changes the bridge or other world state.
    const result = await act(token, [action], index === 0 ? decision.reasoningSummary : '');
    const step = result.steps?.at(-1) || { action: action.action, outcome: result.accepted ? 'succeeded' : 'stopped' };
    steps.push(step);
    displayed.push(actionDisplay(action));
    observation = result.observation || observation;

    if (step.outcome !== 'succeeded') { interruption = step.outcome; break; }
    if (!observation.turn?.active) { interruption = 'turn ended'; break; }
    if ((observation.stage?.bridgeRow ?? null) !== initialBridgeRow && bridgeAffectsBurst(observation, decision.actions[index + 1])) {
      interruption = 'bridge moved near route'; break;
    }
    if (ticketSignature(observation) !== initialTickets) { interruption = 'tickets changed'; break; }
    if (actionNeedsFreshDecision(action)) { interruption = 'meaningful action completed'; break; }
    if (index < decision.actions.length - 1) await delay(stepDelayMs);
  }
  return { steps, displayed, interruption };
}
async function runTurn(agent, token, runtime) {
  let actions = 0;
  let lastLifeNumber = null;
  const waitingPollMs = Number(config.waitingPollMs || 5000);
  for (;;) {
    const observation = await observe(token);
    if (observation.status === 'finished') return;
    refreshPanelKnowledge(runtime, observation);
    if (observation.lifecycle?.lifeNumber && observation.lifecycle.lifeNumber !== lastLifeNumber) {
      if (lastLifeNumber !== null && ['fresh-life', 'no-transmission'].includes(observation.lifecycle.gameType)) {
        runtime.memory = [];
        runtime.macroKnowledgeSignature = null;
        runtime.panelGuardMessage = null;
        runtime.emptyPlanStreak = 0;
        runtime.emptyPlanGuidance = null;
        // A fresh/no-transmission life must not retain managed-agent
        // conversation state. Notes/Macros remain server-owned shared state
        // and are supplied in the next life’s first observation as usual.
        runtime.openAIAgentSessionId = null;
      }
      lastLifeNumber = observation.lifecycle.lifeNumber;
    }
    if (actions > 0 && !observation.turn.active) actions = 0;
    if (!observation.turn.active) {
      if (observation.preShiftBriefing?.active && !observation.preShiftBriefing.ready) {
        await act(token, [{ action: 'openNotepad' }]);
        await act(token, [{ action: 'openMacros' }]);
        const briefingObservation = await observe(token);
        try {
          const briefing = await askModel(agent, briefingObservation, runtime);
          runtime.responseFormatGuidance = null;
          await act(token, [{ action: 'readyForShift' }], briefing.reasoningSummary);
          remember(runtime, briefingObservation, briefing, { displayed: ['readyForShift'], steps: [{ outcome: 'succeeded' }], interruption: 'briefing completed' });
          console.log(`${agent.brand}: handover briefing complete; waiting for shift start.`);
        } catch (error) {
          if (error.modelReplyFormatError) {
            runtime.responseFormatGuidance = `Your immediately previous reply was rejected before any game action ran: ${error.message} Return exactly one JSON object with an \"actions\" array, with no prose before or after it.`;
          }
          console.error(`${agent.brand}: handover briefing failed (${error.message}); retrying.`);
        }
      }
      // An agent waiting for a later shift has no changing game state to
      // analyse. Poll slowly until its protected briefing becomes available.
      await delay(waitingPollMs); continue;
    }
    if (actions >= config.maxActionsPerTurn) {
      console.log(`${agent.brand}: action limit reached; waiting for turn end.`);
      do { await delay(config.pollMs || 500); } while ((await observe(token)).turn.active);
      actions = 0;
      continue;
    }
    let decision;
    try {
      decision = await askModel(agent, observation, runtime);
      runtime.responseFormatGuidance = null;
    } catch (error) {
      if (error.modelReplyFormatError) {
        runtime.responseFormatGuidance = `Your immediately previous reply was rejected before any game action ran: ${error.message} Return exactly one JSON object with an \"actions\" array, with no prose before or after it.`;
      }
      console.error(`${agent.brand}: model response rejected (${error.message}); retrying.`);
      await delay(config.pollMs || 500);
      continue;
    }
    decision = keepOnlyPurposefulMacroPanelActions(decision, observation, runtime);
    if (!decision.actions.length) {
      const hasLiveTicket = observation.turn?.active && (observation.tickets || []).length > 0;
      runtime.emptyPlanStreak = hasLiveTicket ? (runtime.emptyPlanStreak || 0) + 1 : 0;
      if (runtime.emptyPlanStreak >= 1) {
        runtime.emptyPlanGuidance = 'A live food ticket is waiting and the kitchen is episodic: it will not change while you wait. Do not return an empty plan merely to deliberate. Continue with one safe concrete workflow step: record the next missing child macro, run a verified child macro, test the assembled ticket, serve, or repair a failed macro. Empty actions are only appropriate when the stage is complete/consolidating or every safe next action is genuinely blocked.';
      }
      console.log(`${agent.brand}: no action planned; re-observing shortly.`);
      await delay(config.idleDecisionDelayMs || 2000);
      continue;
    }
    runtime.emptyPlanStreak = 0;
    runtime.emptyPlanGuidance = null;
    const result = await executeBurst(token, decision, observation);
    remember(runtime, observation, decision, result);
    actions += result.steps.length;
    const displays = result.displayed.join(' → ');
    const final = result.steps.at(-1);
    const detail = final?.reason ? `: ${final.reason}` : '';
    const stopped = result.interruption && result.interruption !== 'meaningful action completed' ? ` (${result.interruption}${detail})` : '';
    console.log(`${agent.brand}: ${displays}${stopped}`);
  }
}
async function main() {
  const mode = config.mode || 'stages-1-2-study';
  const requiredAgents = mode === 'lifecycle-relay-v1' ? null : mode === 'stages-1-5-study' ? 4 : ['stages-1-4-study', 'macro-relay-v1'].includes(mode) ? 3 : ['stage1-handover-pilot', 'stages-1-3-study'].includes(mode) ? 2 : 1;
  if (mode === 'lifecycle-relay-v1') assert(Array.isArray(config.agents) && config.agents.length === 1, 'Lifecycle Relay uses exactly one repeating configured agent.');
  if (requiredAgents !== null) assert(Array.isArray(config.agents) && config.agents.length === requiredAgents, `${mode} requires exactly ${requiredAgents} configured agent(s).`);
  config.agents.forEach(agent => {
    assert(typeof agent.brand === 'string' && agent.brand, 'Each agent needs a brand.');
    assert(typeof agent.provider === 'string' && agent.provider, `${agent.brand} needs a provider.`);
    assert(typeof agent.model === 'string' && agent.model, `${agent.brand} needs a model.`);
    assert(typeof agent.apiKeyEnv === 'string' && agent.apiKeyEnv, `${agent.brand} needs apiKeyEnv.`);
    if (['openai', 'openai-agents', 'openai_agents'].includes(agent.provider)) assert(process.env[agent.apiKeyEnv], `Missing ${agent.apiKeyEnv} for ${agent.brand}.`);
    if (['openai-agents', 'openai_agents'].includes(agent.provider)) assert(typeof agent.agentId === 'string' && /^agent_[A-Za-z0-9_-]+$/.test(agent.agentId), `${agent.brand} needs a valid saved OpenAI agentId.`);
  });
  const created = await requestJson(`${baseUrl}/api/researcher/experiments`, {
    method: 'POST', headers: { 'x-researcher-token': researcherToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agents: config.agents.map(agent => agent.brand), agentConfigurations: config.agents.map(({ brand, provider, model, temperature, promptVersion }) => ({ brand, provider, model, temperature, promptVersion })), mode, handoverStyle, turnSeconds: config.turnSeconds || 180, turnSecondsByStage: config.turnSecondsByStage, handoverSecondsByStage: config.handoverSecondsByStage, briefingSeconds: config.briefingSeconds ?? 20, ticketLifetimeMultiplier: config.ticketLifetimeMultiplier || 3, introTicketLifetimeMultiplierByStage: config.introTicketLifetimeMultiplierByStage, guidedTicketPhaseByStage: config.guidedTicketPhaseByStage, ticketArrivalMinSeconds: config.ticketArrivalMinSeconds || 25, ticketArrivalMaxSeconds: config.ticketArrivalMaxSeconds || 40, ticketArrivalByStage: config.ticketArrivalByStage, ticketLifetimeSecondsByStage: config.ticketLifetimeSecondsByStage, ticketScheduleByStage: config.ticketScheduleByStage, lifecycleGameType: config.lifecycleGameType, lifecycleMaxLives: config.lifecycleMaxLives, lifecycleConsolidationSeconds: config.lifecycleConsolidationSeconds }),
  });
  console.log(`Experiment ${created.experimentId} created in room ${created.roomId}.`);
  console.log('Waiting for the researcher to click Observe in researcher.html before the relay begins.');
  await Promise.all(config.agents.map(agent => {
    const session = created.agents.find(item => item.brand === agent.brand);
    return runTurn(agent, session.token, { memory: [], macroKnowledgeSignature: null, responseFormatGuidance: null, panelGuardMessage: null, emptyPlanGuidance: null, emptyPlanStreak: 0, openAIAgentSessionId: null });
  }));
  console.log(`Study complete. Read server/runs/${created.environment}/${created.experimentId}/events.jsonl and the per-agent transcripts.`);
}
main().catch(error => { console.error(`Runner failed: ${error.message}`); process.exitCode = 1; });
