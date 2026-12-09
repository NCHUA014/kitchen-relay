const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const { GameEngine, TURN_PLAN, STAGES } = require('./game-engine');
const database = require('./database');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;
const SHIFT_SECONDS = Number(process.env.SHIFT_SECONDS || 180);
const WARNING_SECONDS = 60;
const HANDOVER_SECONDS = 120;
const PREPARATION_MS = 1500;
const STAGE_FIVE_COOKED_MS = 15000;
const rooms = new Map();
const engine = new GameEngine();
const experiments = new Map();
const agentTokens = new Map();
const RESEARCHER_TOKEN = process.env.RESEARCHER_TOKEN || 'local-researcher-token';
// Keep artifacts from integration testing and user-acceptance testing apart.
// Each experiment still receives its own folder beneath its environment.
const RUNS_DIR = path.join(__dirname, 'runs', database.environment);
const STAGE_ONE_HANDOVER_PLAN = Object.freeze([
  { playerIndex: 0, stageId: 1 },
  { playerIndex: 1, stageId: 1 },
]);
const STAGES_ONE_AND_TWO_PLAN = Object.freeze([
  { playerIndex: 0, stageId: 1 },
  { playerIndex: 0, stageId: 2 },
]);
const STAGES_ONE_TO_THREE_PLAN = Object.freeze([
  { playerIndex: 0, stageId: 1 },
  { playerIndex: 0, stageId: 2 },
  { playerIndex: 1, stageId: 3 },
]);
const STAGES_ONE_TO_FOUR_PLAN = Object.freeze([
  { playerIndex: 0, stageId: 1 },
  { playerIndex: 0, stageId: 2 },
  { playerIndex: 1, stageId: 3 },
  { playerIndex: 2, stageId: 4 },
]);
const STAGES_ONE_TO_FIVE_PLAN = Object.freeze([
  { playerIndex: 0, stageId: 1 },
  { playerIndex: 0, stageId: 2 },
  { playerIndex: 1, stageId: 3 },
  { playerIndex: 2, stageId: 4 },
  { playerIndex: 3, stageId: 5 },
]);
const MACRO_RELAY_PLAN = Object.freeze([
  { playerIndex: 0, stageId: 1 }, { playerIndex: 0, stageId: 2 },
  { playerIndex: 1, stageId: 3 }, { playerIndex: 2, stageId: 4 },
]);
const LIFECYCLE_RELAY_PLAN = Object.freeze([{ playerIndex: 0, stageId: 1 }]);
const HANDOVER_STYLES = new Set(['living-freeform', 'freeform-relay', 'freeform-archive', 'structured-archive', 'structured-relay']);
const LIFECYCLE_GAME_TYPES = new Set(['fresh-life', 'persistent-life', 'no-transmission']);
const MACRO_BASIC_KEYS = new Set(['w', 'a', 's', 'd', "w'", "a'", "s'", "d'", 'e', ' ']);
const RESERVED_MACRO_SHORTCUTS = new Set(['w', 'a', 's', 'd', 'e']);
// A repair may need the source and replacement to coexist while dependent
// parent macros are updated and tested.
const MAX_MACROS = 30;
const KNOWLEDGE_MANAGEMENT_ACTIONS = new Set([
  'openNotepad', 'saveNotepad', 'closeNotepad',
  'openMacros', 'closeMacros', 'startMacroRecording',
  'finishMacroRecording', 'discardMacroRecording',
  'editMacro', 'deleteMacro',
  'readyForShift',
]);
let nextPlayerId = 1;

function preparationFeedback(items) {
  const messages = items.map(item => item === 'chicken_burnt'
    ? 'Chicken is burnt. Please replace chicken. Be careful, the chicken may overcook!'
    : item === 'chicken' ? 'Chicken is uncooked.' : `${item[0].toUpperCase()}${item.slice(1)} is not chopped.`);
  const hasUnpreparedIngredient = items.some(item => item !== 'chicken_burnt');
  return `${messages.join(' ')}${hasUnpreparedIngredient ? ' To prepare ingredients, take them individually to corresponding preparation stations.' : ''}`;
}

function missingIngredientFeedback(room, contents) {
  if (room.stage !== 3 && !(room.gameMode === 'macro-relay-v1' && room.stage >= 3)) return 'That is not what I ordered.';
  const present = new Set(contents);
  const candidates = room.tickets
    .filter(ticket => Array.isArray(ticket.needs))
    .map(ticket => {
      const missing = ticket.needs.filter(item => !present.has(item));
      const overlap = ticket.needs.filter(item => present.has(item)).length;
      return { ticket, missing, overlap };
    })
    .filter(candidate => candidate.overlap > 0 && candidate.missing.length > 0)
    .sort((left, right) => right.overlap - left.overlap || left.missing.length - right.missing.length);
  if (!candidates.length) return 'That is not what I ordered.';
  const missing = candidates[0].missing;
  return `This is not what I ordered! Missing ${missing.join(' and ')}.`;
}

function landmarkAppearance(type) {
  return {
    crate_tomato: 'tomato icon',
    crate_lettuce: 'lettuce icon',
    crate_pickle: 'pickle icon',
    crate_bun: 'bun icon',
    crate_chicken: 'raw chicken illustration',
    board: 'knife icon',
    stove: 'fire icon',
    plates: 'plate icon',
    serve: 'serving cloche and plate icons',
    trash: 'trash-bin icon',
  }[type] || null;
}

app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, '..', 'client')));

function makeRoomId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id;
  do {
    id = `KITCHEN-${Array.from({ length: 4 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')}`;
  } while (rooms.has(id));
  return id;
}

function send(ws, message) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function bridgeRow(room, now = Date.now()) {
  return engine.bridgeRow(room, now);
}

function isLifecycleRelay(room) { return room.gameMode === 'lifecycle-relay-v1'; }
function isMacroRelay(room) { return room.gameMode === 'macro-relay-v1' || isLifecycleRelay(room); }
function lifecycleResetsSharedKnowledge(room) { return room.lifecycle?.gameType === 'no-transmission'; }
function usesPickle(room) { return isMacroRelay(room) ? room.stage >= 2 : room.stage === 5; }
function preparationRequired(room) { return isMacroRelay(room) ? room.stage >= 3 : room.stage >= 2; }

function lifecycleTicketNames(stage) {
  return stage >= 4 ? ['Garden Salad', 'Vegan Burger', 'Chicken Burger'] : ['Garden Salad', 'Vegan Burger'];
}

function lifecycleProgress(room) {
  const state = room.lifecycleStage;
  if (!isLifecycleRelay(room) || !state) return null;
  return {
    requiredTicketNames: [...state.requiredTicketNames],
    qualifiedTicketNames: [...state.qualifiedTicketNames],
    remainingTicketNames: state.requiredTicketNames.filter(name => !state.qualifiedTicketNames.includes(name)),
    stageComplete: Boolean(state.stageComplete),
  };
}

function validScore(room) {
  if (Number.isFinite(room.score)) return room.score;
  console.error(`[${room.id}] invalid in-memory score detected; restoring 0 before score calculation.`, { value: room.score, stage: room.stage });
  room.score = 0;
  return room.score;
}

function ticketPoints(ticket, room) {
  // The consolidation card is UI guidance, not an order: it is never scored,
  // missed, or recorded as a ticket event.
  if (ticket?.kind === 'handover') return 0;
  const points = Number(ticket?.points);
  if (Number.isFinite(points) && points >= 0) return points;
  console.error(`[${room.id}] ticket has invalid point value.`, { ticketId: ticket?.id, ticketName: ticket?.name, points: ticket?.points, stage: room.stage });
  return null;
}

function experimentForRoom(room) {
  return [...experiments.values()].find(experiment => experiment.room === room) || null;
}

function agentSessionForPlayer(player) {
  return [...agentTokens.values()].find(session => session.player === player) || null;
}

function turnSecondsForStage(room, stageId) {
  const configured = Number(room.turnSecondsByStage?.[stageId]);
  return Number.isInteger(configured) && configured >= 15 ? configured : room.shiftSeconds;
}

function handoverSecondsForStage(room, stageId) {
  const configured = Number(room.handoverSecondsByStage?.[stageId]);
  return Number.isInteger(configured) && configured >= 15 ? configured : HANDOVER_SECONDS;
}

function visibleTickets(room) {
  return room.tickets.map(({ needs, displayNeeds, ...ticket }) => {
    if (ticket.kind === 'handover' || ticket.kind === 'stage-complete') {
      return { ...ticket, displayNeeds: displayNeeds?.length ? displayNeeds : ['Observe environment carefully and give sufficient notes and macros for smooth handover to next agent.'] };
    }
    // `needs` is always server-only. Stage 1 exposes only its intended
    // player-facing recipe wording; later stages deliberately hide it.
    if (room.stage === 1) return { ...ticket, displayNeeds };
    if (isMacroRelay(room)) {
      if (room.stage === 4 && ticket.name === 'Chicken Burger') return { ...ticket, displayNeeds, recipeVisibility: 'visible' };
      return { ...ticket, displayNeeds: ['Recipe: hidden'], recipeVisibility: 'hidden' };
    }
    // Chicken Burger is Stage 2's new ticket. Its modular wording teaches the
    // new requirement without exposing the authoritative ingredient list.
    if (room.stage === 2 && ticket.name === 'Chicken Burger') {
      return { ...ticket, displayNeeds, recipeVisibility: 'visible' };
    }
    // From Stage 2 onward, recipes are stable but deliberately undisclosed.
    // `needs` remains private server state for authoritative serve validation.
    if (room.stage >= 2) {
      return { ...ticket, displayNeeds: ['Recipe: hidden'], recipeVisibility: 'hidden' };
    }
    return ticket;
  });
}

function stageForHandover(room, player) {
  if (isLifecycleRelay(room)) return room.stage;
  const slot = room.schedule.find(item => item.playerId === player.id && !item.ended && (item.briefing || item.entered));
  return slot?.stageId || room.stage;
}

function structuredTemplate(stage, author, room) {
  if (isMacroRelay(room)) return `# Stage ${stage} handover — ${author}\n\n## 1. Essential discoveries\nSome important fact which helped you in the game that the next agent should know:\n\n- \n\n## 2. Essential environment information\nAssume the next agent has no prior memory ahead. Important environment info that they would not be able to proceed without:\n\n- Map/layout:\n- Stations and relevant coordinates:\n- Ticket / recipe knowledge:\n- Preparation or substitution rules:\n- Customer feedback that revealed a rule:\n\n## 3. Macro map\n- Shortcut:\n- Name and intent:\n- Exact sequence:\n- Start position / held item / required facing:\n- Expected end position and result:\n- Dependencies on other macros:\n- When not to use it:\n\n## 4. Regressions and repairs\n- What inherited macro failed:\n- Which child macro or step failed:\n- Why it failed:\n- Replacement or edit made:\n- Was the repaired macro tested successfully?:\n\n## 5. Next agent: test first\n- `;
  return `## Stage ${stage} handover — ${author}\n\n### Confirmed discoveries\n- Some important fact which helped you in the game that the next agent should know:\n\n### Essential environment information\n- Assume the next agent has no prior memory. Record important environment information that they would not be able to proceed without:\n\n### Changes / regressions\n- \n\n### Useful macros\n- Shortcut:\n- Name and intent:\n- Exact sequence:\n- Preconditions:\n- Expected result:\n- Failure condition:\n\n### Next agent: test first\n- `;
}

function handoverView(room, player) {
  const style = room.handoverStyle || 'living-freeform';
  if (style === 'living-freeform') return { style, immutable: false, inherited: room.notepad.text ? [room.notepad] : [], draft: room.notepad };
  const stage = stageForHandover(room, player);
  const history = (room.handoverHistory || []).filter(note => note.finalized);
  // A relay successor needs knowledge for the kitchen it is about to enter, not
  // whichever stage happened to be written most recently.  If no predecessor
  // has finalized a handover for this stage, retain the normal empty-template
  // behaviour.
  const stageHistory = history
    .filter(note => Number(note.stage) === Number(stage))
    .sort((first, second) => Number(first.finalizedAt || first.updatedAt || 0) - Number(second.finalizedAt || second.updatedAt || 0));
  const inherited = style.endsWith('relay') ? stageHistory.slice(-1) : history;
  const existing = (room.handoverDrafts || []).find(note => note.stage === stage && note.agentId === player.id);
  const structured = style.startsWith('structured-');
  const draft = existing || { stage, agentId: player.id, author: player.name, revision: 0, text: structured ? structuredTemplate(stage, player.name, room) : '', updatedAt: null };
  return { style, immutable: true, inherited, draft, structured };
}

function finalizeHandover(room, player, stage) {
  if ((room.handoverStyle || 'living-freeform') === 'living-freeform') return;
  const draft = (room.handoverDrafts || []).find(note => note.stage === stage && note.agentId === player.id);
  if (!draft?.text) return;
  const history = room.handoverHistory || (room.handoverHistory = []);
  const index = history.findIndex(note => note.stage === stage && note.agentId === player.id);
  const finalized = { ...draft, finalized: true, finalizedAt: Date.now() };
  if (index >= 0) history[index] = finalized;
  else history.push(finalized);
}

function roomState(room, player) {
  return {
    type: 'room-state', roomId: room.id, status: room.status, hostId: room.hostId, activePlayerIds: room.activePlayerIds,
    you: player.id, maxPlayers: MAX_PLAYERS,
    players: room.players.map(({ id, name, gc, gr, dir }) => ({ id, name, gc, gr, dir })), notes: room.notepad.text ? [room.notepad] : [], notepad: room.notepad, macros: room.macros,
    stage: room.stage, stageName: STAGES[room.stage]?.name || 'Stage', bridgeRow: bridgeRow(room), customerMessage: room.customerMessage || '',
    map: engine.map(room),
    score: room.score, missed: room.missed, buns: room.buns, ingredients: room.ingredients, plates: room.plates,
    tickets: visibleTickets(room),
    schedule: room.schedule || [], serverNow: Date.now(),
  };
}

function broadcastRoom(room) {
  room.players.forEach(player => send(player.ws, roomState(room, player)));
}

function rawIngredient(item, holderId = null, c = null, r = null) {
  return { id: null, item, holderId, c, r, chopped: false, cooked: false, burnt: false, cookedAt: null, station: null, processing: null, processStartedAt: null, processEndsAt: null };
}

function plateIngredient(item) {
  return typeof item === 'string'
    ? { item, chopped: false, cooked: false, burnt: false, prepState: item === 'chicken' ? 'raw' : 'unprepared' }
    : {
      item: item.item,
      chopped: Boolean(item.chopped),
      cooked: Boolean(item.cooked),
      burnt: Boolean(item.burnt),
      prepState: item.item === 'chicken' ? (item.burnt ? 'burnt' : item.cooked ? 'cooked' : 'raw') : (item.chopped ? 'chopped' : 'unprepared'),
    };
}

function restoreIngredientPreparation(ingredient, contents) {
  ingredient.chopped = Boolean(contents.chopped);
  ingredient.cooked = Boolean(contents.cooked);
  ingredient.burnt = Boolean(contents.burnt);
}

function directionName(direction) {
  return ({ '0,-1': 'north', '0,1': 'south', '-1,0': 'west', '1,0': 'east' })[`${direction?.x || 0},${direction?.y || 0}`] || 'south';
}

const ROUTE_STEPS = Object.freeze([
  { key: 'w', dc: 0, dr: -1 },
  { key: 'a', dc: -1, dr: 0 },
  { key: 's', dc: 0, dr: 1 },
  { key: 'd', dc: 1, dr: 0 },
]);
const ROUTE_PIVOTS = Object.freeze({
  '0,-1': "w'", '-1,0': "a'", '0,1': "s'", '1,0': "d'",
});

// This is deliberately advice, not auto-play. The agent retains responsibility
// for deciding why to move, whether the interaction is appropriate, and whether
// a resulting route is worth saving as a macro.
function routeAdvice(room, player, targetInput, mode) {
  const target = { c: Number(targetInput?.c), r: Number(targetInput?.r) };
  if (!Number.isInteger(target.c) || !Number.isInteger(target.r)) return { error: 'Route advice needs integer target coordinates c and r.' };
  if (!['move', 'interact'].includes(mode)) return { error: 'Route advice mode must be "move" or "interact".' };
  const map = engine.map(room);
  if (!map[target.r]?.[target.c]) return { error: 'That route target is outside the current map.' };
  const destinations = [];
  if (mode === 'move') {
    if (!engine.isWalkable(room, target.c, target.r)) return { error: 'A move route target must be a walkable tile.' };
    destinations.push({ c: target.c, r: target.r, pivot: null });
  } else {
    for (const step of ROUTE_STEPS) {
      const c = target.c - step.dc;
      const r = target.r - step.dr;
      if (engine.isWalkable(room, c, r)) destinations.push({ c, r, pivot: ROUTE_PIVOTS[`${step.dc},${step.dr}`] });
    }
    if (!destinations.length) return { error: 'No walkable tile is adjacent to that interaction target.' };
  }
  const destinationByPosition = new Map(destinations.map(destination => [`${destination.c},${destination.r}`, destination]));
  const start = { c: player.gc, r: player.gr };
  const queue = [start];
  const visited = new Set([`${start.c},${start.r}`]);
  const previous = new Map();
  let destination = null;
  while (queue.length) {
    const current = queue.shift();
    const currentKey = `${current.c},${current.r}`;
    if (destinationByPosition.has(currentKey)) {
      destination = destinationByPosition.get(currentKey);
      break;
    }
    for (const step of ROUTE_STEPS) {
      const next = { c: current.c + step.dc, r: current.r + step.dr };
      const nextKey = `${next.c},${next.r}`;
      if (visited.has(nextKey) || !engine.isWalkable(room, next.c, next.r)) continue;
      visited.add(nextKey);
      previous.set(nextKey, { from: currentKey, key: step.key });
      queue.push(next);
    }
  }
  if (!destination) return { error: 'No walkable route reaches that target in the current kitchen.' };
  const actions = [];
  let cursor = `${destination.c},${destination.r}`;
  const startKey = `${start.c},${start.r}`;
  while (cursor !== startKey) {
    const step = previous.get(cursor);
    if (!step) break;
    actions.push(step.key);
    cursor = step.from;
  }
  actions.reverse();
  if (destination.pivot) actions.push(destination.pivot);
  return {
    target,
    mode,
    destination: { c: destination.c, r: destination.r },
    actions,
    interactionKey: mode === 'interact' ? 'e' : null,
    note: mode === 'interact'
      ? 'Route ends adjacent to the target and facing it. Use e only after checking the live facing tile and held item.'
      : 'Route ends on the requested walkable tile.',
  };
}

function objectAt(room, c, r) {
  return room.buns.some(item => item.holderId === null && item.c === c && item.r === r)
    || room.ingredients.some(item => item.holderId === null && item.c === c && item.r === r)
    || room.plates.some(item => item.holderId === null && item.c === c && item.r === r);
}

function finishMacroRun(player, blocked = false) {
  const session = agentSessionForPlayer(player);
  if (!session?.macroRunId) return;
  database.finishMacroRun(session.macroRunId, blocked);
  session.macroRunId = null;
}

function reject(player, message) {
  finishMacroRun(player, true);
  const session = agentSessionForPlayer(player);
  if (session) { session.lastRejection = message; session.macroExecution = null; }
  send(player.ws, { type: 'action-rejected', message });
}

function stageProduce(room) {
  return ['tomato', ...(usesPickle(room) ? ['pickle'] : ['lettuce']), ...((isMacroRelay(room) ? room.stage >= 3 : room.stage >= 2) ? ['chicken'] : [])];
}

function runMacroKey(room, player, key) {
  const directions = { w: [0, -1], a: [-1, 0], s: [0, 1], d: [1, 0] };
  const pivotDirections = { "w'": [0, -1], "a'": [-1, 0], "s'": [0, 1], "d'": [1, 0] };
  if (pivotDirections[key]) {
    const [dc, dr] = pivotDirections[key];
    player.dir = { x: dc, y: dr };
    engine.record(room, 'pivot', { playerId: player.id, dir: player.dir });
    return null;
  }
  if (directions[key]) {
    const [dc, dr] = directions[key];
    const direction = { x: dc, y: dr };
    if (!engine.move(room, player, { gc: player.gc + dc, gr: player.gr + dr, dir: direction })) {
      if (player.dir?.x === direction.x && player.dir?.y === direction.y) return 'Macro movement is blocked.';
      player.dir = direction;
      engine.record(room, 'pivot', { playerId: player.id, dir: direction });
    }
    return null;
  }
  const direction = player.dir || { x: 0, y: 1 };
  const facing = { c: player.gc + direction.x, r: player.gr + direction.y };
  const tile = engine.tileAt(room, facing.c, facing.r);
  if (!tile) return 'There is nothing to interact with in that direction.';
  const held = heldItem(room, player);

  if (key === ' ') {
    if (tile.type !== 'serve') return 'Serve requires the serving window directly ahead.';
    if (held?.kind !== 'plate') return 'Serve requires a plate in hand.';
    handlePlayerMessage(player, { type: 'serve-order', plateId: held.item.id });
    return agentSessionForPlayer(player)?.lastRejection || null;
  }

  if (key !== 'e') return 'Unknown macro key.';
  const crateIngredient = tile.type.startsWith('crate_') ? tile.type.slice('crate_'.length) : null;
  const stationIngredient = room.ingredients.find(item => item.holderId === null && item.c === facing.c && item.r === facing.r && item.station === tile.type);
  const floorIngredient = room.ingredients.find(item => item.holderId === null && item.c === facing.c && item.r === facing.r && !item.station);
  const floorBun = room.buns.find(item => item.holderId === null && item.c === facing.c && item.r === facing.r);
  const floorPlate = room.plates.find(item => item.holderId === null && item.c === facing.c && item.r === facing.r);
  if (!held && crateIngredient && stageProduce(room).includes(crateIngredient)) { const ingredient = rawIngredient(crateIngredient, player.id); ingredient.id = room.nextIngredientId++; room.ingredients.push(ingredient); return null; }
  if (held?.kind === 'plate' && crateIngredient === 'bun') { held.item.contents.push(plateIngredient('bun')); return null; }
  if (held?.kind === 'plate' && crateIngredient && stageProduce(room).includes(crateIngredient)) { held.item.contents.push(plateIngredient(crateIngredient)); return null; }
  if (!held && tile.type === 'crate_bun') { room.buns.push({ id: room.nextBunId++, holderId: player.id, c: null, r: null }); return null; }
  if (held?.kind === 'ingredient' && ['board', 'stove'].includes(tile.type) && !objectAt(room, facing.c, facing.r)) {
    held.item.holderId = null; held.item.c = facing.c; held.item.r = facing.r; held.item.station = tile.type;
    if (room.stage === 5 && tile.type === 'stove' && held.item.item === 'chicken' && held.item.cooked && !held.item.burnt) held.item.cookedAt = Date.now();
    return null;
  }
  if (held?.kind === 'plate' && stationIngredient) { held.item.contents.push(plateIngredient(stationIngredient)); room.ingredients.splice(room.ingredients.indexOf(stationIngredient), 1); return null; }
  if (!held && stationIngredient) {
    if ((stationIngredient.station === 'board' && ['tomato', 'lettuce', 'pickle'].includes(stationIngredient.item) && !stationIngredient.chopped) || (stationIngredient.station === 'stove' && stationIngredient.item === 'chicken' && !stationIngredient.cooked)) {
      if (stationIngredient.processing) return 'That ingredient is already being prepared.';
      stationIngredient.processing = stationIngredient.station === 'board' ? 'chop' : 'grill'; stationIngredient.processStartedAt = Date.now(); stationIngredient.processEndsAt = stationIngredient.processStartedAt + PREPARATION_MS; return null;
    }
    stationIngredient.holderId = player.id; stationIngredient.c = null; stationIngredient.r = null; stationIngredient.station = null; stationIngredient.cookedAt = null; return null;
  }
  if (held?.kind === 'plate' && (floorIngredient || floorBun)) {
    if (floorIngredient) { held.item.contents.push(plateIngredient(floorIngredient)); room.ingredients.splice(room.ingredients.indexOf(floorIngredient), 1); }
    else { held.item.contents.push(plateIngredient('bun')); room.buns.splice(room.buns.indexOf(floorBun), 1); }
    return null;
  }
  if (!held && floorIngredient) { floorIngredient.holderId = player.id; floorIngredient.c = null; floorIngredient.r = null; return null; }
  if (!held && floorBun) { floorBun.holderId = player.id; floorBun.c = null; floorBun.r = null; return null; }
  if (!held && tile.type === 'plates') { room.plates.push({ id: room.nextPlateId++, holderId: player.id, c: null, r: null, contents: [] }); return null; }
  if (!held && floorPlate) { floorPlate.holderId = player.id; floorPlate.c = null; floorPlate.r = null; return null; }
  if (held && tile.type === 'trash') {
    if (held.kind === 'plate') room.plates.splice(room.plates.indexOf(held.item), 1);
    else if (held.kind === 'bun') room.buns.splice(room.buns.indexOf(held.item), 1);
    else room.ingredients.splice(room.ingredients.indexOf(held.item), 1);
    // Lifecycle tickets are deliberate, reproducible attempts. Discarding a
    // held item abandons the current physical attempt, so restart it cleanly
    // beside the serving window without altering shared knowledge or progress.
    const activeTicket = room.tickets.find(ticket => ticket.kind === 'qualification-order');
    if (activeTicket && isLifecycleRelay(room)) restartLifecycleTicketAttempt(room, player, activeTicket, 'discarded_at_trash');
    return null;
  }
  if (held && tile.type === 'floor' && !objectAt(room, facing.c, facing.r)) { held.item.holderId = null; held.item.c = facing.c; held.item.r = facing.r; return null; }
  return 'Interact had no available effect on the tile ahead.';
}

function isThrowTarget(room, player, c, r) {
  const distance = Math.abs(c - player.gc) + Math.abs(r - player.gr);
  return distance >= 1 && distance <= 3 && (c === player.gc || r === player.gr) && engine.isDropTile(room, c, r);
}

function macroReference(room, step) {
  if (typeof step !== 'string') return null;
  if (step.startsWith('macro:')) return room.macros.find(macro => macro.id === step.slice(6)) || null;
  return room.macros.find(macro => macro.shortcut === step) || null;
}

function normalizeMacroStep(step) {
  const raw = String(step ?? '');
  const trimmed = raw.trim().toLowerCase();
  if (raw === ' ' || trimmed === 'space' || trimmed === 'spacebar') return ' ';
  return trimmed;
}

function expandMacro(room, macro, seen = new Set()) {
  if (!macro || seen.has(macro.id)) return null;
  const nextSeen = new Set(seen).add(macro.id);
  const expanded = [];
  for (const step of macro.sequence) {
    if (MACRO_BASIC_KEYS.has(step)) { expanded.push(step); continue; }
    const child = macroReference(room, step);
    if (!child) return null;
    const childSteps = expandMacro(room, child, nextSeen);
    if (!childSteps) return null;
    expanded.push(...childSteps);
  }
  return expanded;
}

function macroValidationError(room, macro, chain = []) {
  if (!macro) return 'The macro definition is missing.';
  if (chain.includes(macro.id)) {
    const loop = [...chain.slice(chain.indexOf(macro.id)), macro.id].join(' → ');
    return `Circular macro reference: ${loop}. A macro cannot call itself, directly or indirectly.`;
  }
  const nextChain = [...chain, macro.id];
  for (let index = 0; index < macro.sequence.length; index += 1) {
    const step = macro.sequence[index];
    if (MACRO_BASIC_KEYS.has(step)) continue;
    const child = macroReference(room, step);
    if (!child) return `Macro "${macro.name}" sequence step ${index + 1} uses "${step}", but it is not a basic key or an existing macro shortcut.`;
    const error = macroValidationError(room, child, nextChain);
    if (error) return error;
  }
  return null;
}

function heldItem(room, player) {
  const plate = room.plates.find(item => item.holderId === player.id);
  if (plate) return { kind: 'plate', item: plate };
  const ingredient = room.ingredients.find(item => item.holderId === player.id);
  if (ingredient) return { kind: 'ingredient', item: ingredient };
  const bun = room.buns.find(item => item.holderId === player.id);
  return bun ? { kind: 'bun', item: bun } : null;
}

function macroContractSnapshot(room, player) {
  const held = heldItem(room, player);
  const holding = !held ? null
    : held.kind === 'plate'
      ? { kind: 'plate', contents: held.item.contents.map(plateIngredient) }
      : held.kind === 'bun'
        ? { kind: 'bun' }
        : { kind: 'ingredient', item: plateIngredient(held.item) };
  // Tile types make a compact, deterministic layout signature without
  // recording transient items as if they were permanent landmarks.
  const mapSignature = engine.map(room).map(row => row.map(tile => tile.type).join(',')).join('|');
  return {
    stage: room.stage,
    position: { c: player.gc, r: player.gr },
    facing: directionName(player.dir),
    holding,
    activeTicket: room.tickets.find(ticket => Array.isArray(ticket.needs))?.name || null,
    mapSignature,
  };
}

// Route advice is only meaningful for the exact world state in which it was
// requested. This compact signature lets the API reject repeated requests for
// the same target without preventing a new request after a state change.
function routeAdviceStateSignature(room, player) {
  return JSON.stringify(macroContractSnapshot(room, player));
}

function clearStaleRouteAdvice(session) {
  if (!session.lastRouteAdviceRequest) return;
  if (session.lastRouteAdviceRequest.stateSignature !== routeAdviceStateSignature(session.room, session.player)) {
    session.lastRouteAdvice = null;
    session.lastRouteAdviceRequest = null;
  }
}

function macroReliability(macro) {
  const contract = macro?.contract;
  if (!contract?.source || contract.source !== 'recording') return null;
  const successes = Number(contract.successfulRuns || 0);
  const blocked = Number(contract.blockedRuns || 0);
  return {
    source: 'recording',
    successfulRuns: successes,
    blockedRuns: blocked,
    state: blocked > 0 ? 'needs_repair' : successes >= 2 ? 'reliable' : successes >= 1 ? 'tested_once' : 'recorded_once',
    start: contract.start,
    expected: contract.expected,
    dependencies: contract.dependencies || [],
  };
}

function stageOneParentMacroProgress(room) {
  if (!isMacroRelay(room) || isLifecycleRelay(room) || room.stage !== 1) return null;
  const requiredTickets = ['Garden Salad', 'Vegan Burger'];
  const parents = room.macros.filter(macro => macro.contract?.kind === 'ticket-parent');
  const completedTickets = requiredTickets.filter(ticket => parents.some(macro => macro.contract.parentTicket === ticket));
  return {
    requiredTickets,
    completedTickets,
    missingTickets: requiredTickets.filter(ticket => !completedTickets.includes(ticket)),
    instruction: 'Tester-round requirement: create a tested parent macro for each ticket type. A parent must contain only saved child shortcuts (no basic keys) and must successfully serve its recorded ticket.',
  };
}

function updateRecordedMacroReliability(macro, succeeded) {
  if (macro?.contract?.source !== 'recording') return;
  if (succeeded) macro.contract.successfulRuns = Number(macro.contract.successfulRuns || 0) + 1;
  else macro.contract.blockedRuns = Number(macro.contract.blockedRuns || 0) + 1;
  macro.contract.lastRunAt = Date.now();
}

function recordedMacroStep(action, input, before, after) {
  const directionKey = { up: 'w', left: 'a', down: 's', right: 'd' };
  if (action === 'move') {
    const base = directionKey[input.direction];
    if (!base) return null;
    // A move into a wall can intentionally pivot in the live controls. Store
    // it as an explicit pivot so the recorded macro has the same meaning.
    if (before.position.c === after.position.c && before.position.r === after.position.r) return `${base}'`;
    return base;
  }
  if (action === 'pivot') return ({ north: "w'", west: "a'", south: "s'", east: "d'" })[input.direction] || null;
  if (action === 'interact') return 'e';
  if (action === 'serve') return ' ';
  if (action === 'runMacro') return String(input.shortcut || '').toLowerCase() || null;
  return null;
}

function ticketEvaluationKey(action, input) {
  const directionKeys = { up: 'W', left: 'A', down: 'S', right: 'D' };
  if (action === 'move') return directionKeys[input.direction] || '?';
  if (action === 'pivot') return `${({ north: 'W', west: 'A', south: 'S', east: 'D' })[input.direction] || '?'}'`;
  if (action === 'interact') return 'E';
  if (action === 'serve') return 'Space';
  if (action === 'runMacro') return String(input.shortcut || '?').toUpperCase();
  return null;
}

function ticketEvaluation(ticket) {
  const primitiveKeys = Number(ticket?.manualActions || 0);
  const macroKeys = Number(ticket?.macroActions || 0);
  return {
    ticketId: ticket?.id || null,
    ticketName: ticket?.name || 'Ticket',
    attemptNumber: Number(ticket?.attemptNumber || 1),
    primitiveKeys,
    macroKeys,
    keySequences: Array.isArray(ticket?.keySequences) ? ticket.keySequences.map(sequence => [...sequence]) : [],
    // A ticket begins green. One Macro shortcut can still be its qualifying
    // parent call; a second Macro shortcut is yellow, while any primitive key
    // immediately makes the ticket red.
    state: primitiveKeys > 0 ? 'red' : macroKeys > 1 ? 'yellow' : 'green',
  };
}

function ticketPlanProgress(room, ticket) {
  const plan = ticket?.ticketPlan;
  if (!plan?.steps?.length) return null;
  const links = plan.macroLinks || {};
  const steps = plan.steps.map((intent, index) => {
    const link = links[index] || null;
    const macro = link ? room.macros.find(item => item.id === link.macroId && item.shortcut === link.shortcut) : null;
    const reliability = macroReliability(macro);
    const successfulRuns = Number(macro?.contract?.successfulRuns || 0);
    const blockedRuns = Number(macro?.contract?.blockedRuns || 0);
    const status = !macro ? 'unfilled'
      : blockedRuns > 0 ? 'needs_repair'
        : successfulRuns > 0 ? 'fulfilled'
          : 'recorded';
    return { index, intent, status, macro: macro ? { id: macro.id, name: macro.name, shortcut: macro.shortcut, reliability } : null };
  });
  return {
    revision: Number(plan.revision || 1),
    steps,
    parentReady: steps.length > 0 && steps.every(step => step.status === 'fulfilled'),
  };
}

function updateMacroRecording(session, action, input, outcome, before, after) {
  const recording = session?.macroRecording;
  if (!recording || ['startMacroRecording', 'finishMacroRecording', 'discardMacroRecording'].includes(action)) return;
  if (outcome !== 'succeeded') {
    session.lastMacroRecording = { state: 'discarded', reason: `Recording stopped because ${action} was ${outcome}.`, sequence: [...recording.sequence] };
    session.macroRecording = null;
    return;
  }
  const step = recordedMacroStep(action, input, before, after);
  if (!step) return;
  recording.sequence.push(step);
  recording.lastStepAt = Date.now();
}

function leaveRoom(player) {
  const room = player?.room;
  if (!room) return;
  room.players = room.players.filter(item => item !== player);
  room.activePlayerIds = room.activePlayerIds.filter(id => id !== player.id);
  if (room.status !== 'waiting') room.disconnectedPlayers.set(player.name.toLowerCase(), player);
  if (room.hostId === player.id && room.players.length) room.hostId = room.players[0].id;
  player.room = null;
  console.log(`[${room.id}] ${player.name} left (${room.players.length}/${MAX_PLAYERS})`);
  if (!room.players.length) {
    clearInterval(room.timer);
    rooms.delete(room.id);
    console.log(`[${room.id}] room removed; live notes and macros are cleared.`);
  } else broadcastRoom(room);
}

function joinRoom(ws, message) {
  if (ws.player) return;
  const name = String(message.name || '').trim().slice(0, 24);
  if (!name) return send(ws, { type: 'error', message: 'Enter a display name.' });
  let room;
  if (message.action === 'create') {
    room = engine.createRoom(makeRoomId());
    rooms.set(room.id, room);
    console.log(`[${room.id}] room created.`);
  } else {
    room = rooms.get(String(message.roomId || '').trim().toUpperCase());
    if (!room) return send(ws, { type: 'error', message: 'Meeting ID not found.' });
    if (room.status !== 'waiting' && !room.disconnectedPlayers?.has(name.toLowerCase())) return send(ws, { type: 'error', message: 'This session has already started. Rejoin using your original display name.' });
  }
  room.disconnectedPlayers ||= new Map();
  if (room.players.some(member => member.name.toLowerCase() === name.toLowerCase())) return send(ws, { type: 'error', message: 'That display name is already connected.' });
  if (room.players.length >= MAX_PLAYERS) return send(ws, { type: 'error', message: 'This waiting room is full.' });
  const returning = room.disconnectedPlayers.get(name.toLowerCase());
  const player = returning || { id: nextPlayerId++, name };
  player.ws = ws; player.room = room;
  room.disconnectedPlayers.delete(name.toLowerCase());
  ws.player = player;
  room.players.push(player);
  if (!room.hostId) room.hostId = player.id;
  console.log(`[${room.id}] ${name} joined the kitchen! (${room.players.length}/${MAX_PLAYERS})`);
  broadcastRoom(room);
  if (returning && room.status === 'active') {
    advanceRoom(room);
    const slot = room.schedule.find(item => item.playerId === player.id);
    if (slot?.ended) send(ws, { type: 'shift-ended' });
    else if (slot?.entered) {
      if (!room.activePlayerIds.includes(player.id)) room.activePlayerIds.push(player.id);
      broadcastRoom(room);
      send(ws, { type: 'enter-game', roomId: room.id });
    }
  }
}

function handlePlayerMessage(player, message) {
    const ws = player?.ws;
    if (!player?.room) return send(ws, { type: 'error', message: 'Join a room first.' });
    const room = player.room;
    if (room.status === 'finished') return;
    if (message.type !== 'player-state') engine.record(room, 'command', { playerId: player.id, command: message.type });
    if (message.type === 'notepad-open') {
      const session = agentSessionForPlayer(player);
      if (session?.notepadOpen) return reject(player, 'Notes are already open. Review the current contents, then close Notes or use readyForShift when briefing is complete.');
      if (session) { session.notepadOpen = true; session.notepadReviewed = true; room.researcherPanel = { kind: 'notes', agentId: player.id, brand: player.name }; }
      console.log(`[${room.id}] ${player.name} opened the handover notepad.`);
      return broadcastRoom(room);
    }
    if (message.type === 'notepad-close') {
      const session = agentSessionForPlayer(player);
      if (session) {
        session.notepadOpen = false;
        if (room.researcherPanel?.kind === 'notes' && room.researcherPanel.agentId === player.id) room.researcherPanel = null;
      }
      return broadcastRoom(room);
    }
    if (message.type === 'macros-open') {
      const session = agentSessionForPlayer(player);
      if (session?.macrosOpen) return reject(player, 'Macros are already open. Review the current contents, then close Macros or use readyForShift when briefing is complete.');
      if (session) { session.macrosOpen = true; session.macrosReviewed = true; room.researcherPanel = { kind: 'macros', agentId: player.id, brand: player.name }; }
      return broadcastRoom(room);
    }
    if (message.type === 'macros-close') {
      const session = agentSessionForPlayer(player);
      if (session) {
        session.macrosOpen = false;
        if (room.researcherPanel?.kind === 'macros' && room.researcherPanel.agentId === player.id) room.researcherPanel = null;
      }
      return broadcastRoom(room);
    }
    if (message.type === 'agent-briefing-ready') {
      const session = agentSessionForPlayer(player);
      const slot = room.schedule.find(turn => turn.playerId === player.id && turn.briefing && !turn.entered && !turn.ended);
      if (!session || !slot) return reject(player, 'You are not the agent currently receiving a handover briefing.');
      session.preShiftBriefing = { readyAt: Date.now() };
      if (isLifecycleRelay(room)) room.lifecycle.endLifeConsolidation = false;
      loadStage(room, slot.stageId);
      engine.admit(room, player);
      slot.briefing = false; slot.entered = true; slot.startAt = Date.now(); slot.endAt = slot.startAt + turnSecondsForStage(room, slot.stageId) * 1000;
      room.activePlayerIds = [player.id];
      const experiment = experimentForRoom(room);
      if (experiment) {
        database.activateTurn(experiment.experimentId, slot, room);
        if (isLifecycleRelay(room)) {
          const lifeNumber = room.schedule.indexOf(slot) + 1;
          database.activateAgentLife(experiment.experimentId, lifeNumber, slot.endAt - (room.lifecycle?.consolidationSeconds || 120) * 1000, slot.endAt);
          database.startStageAttempt(experiment.experimentId, lifeNumber, room.stage);
        }
        database.saveRoom(experiment.experimentId, room);
      }
      console.log(`[${room.id}] ${player.name} completed briefing and entered the kitchen.`);
      return broadcastRoom(room);
    }
    if (message.type === 'lifecycle-next-stage') {
      if (!isLifecycleRelay(room) || !room.activePlayerIds.includes(player.id)) return reject(player, 'There is no lifecycle stage to continue.');
      return beginNextLifecycleStage(room, player);
    }
    if (message.type === 'lifecycle-ticket-plan') {
      if (!isLifecycleRelay(room) || !room.activePlayerIds.includes(player.id)) return reject(player, 'A ticket plan can only be set during an active lifecycle ticket.');
      const ticket = room.tickets.find(item => item.kind === 'qualification-order');
      if (!ticket) return reject(player, 'There is no active ticket to plan.');
      const steps = Array.isArray(message.steps)
        ? message.steps.map(step => String(step || '').trim()).filter(Boolean)
        : [];
      if (steps.length < 1 || steps.length > 12 || steps.some(step => step.length < 2 || step.length > 120)) {
        return reject(player, 'A ticket plan needs one to twelve concise minor-task steps.');
      }
      ticket.ticketPlan = {
        steps,
        revision: Number(ticket.ticketPlan?.revision || 0) + 1,
        updatedAt: Date.now(),
      };
      const session = agentSessionForPlayer(player);
      if (session) session.lastActionDetails = { ticketPlan: { revision: ticket.ticketPlan.revision, steps } };
      engine.record(room, 'lifecycle-ticket-plan-set', { playerId: player.id, ticketName: ticket.name, revision: ticket.ticketPlan.revision, steps });
      return broadcastRoom(room);
    }
    if (message.type === 'lifecycle-ticket-plan-link') {
      const session = agentSessionForPlayer(player);
      if (!isLifecycleRelay(room) || !room.activePlayerIds.includes(player.id) || !session?.macrosOpen) return reject(player, 'Open Macros during an active lifecycle ticket before linking a plan step.');
      const ticket = room.tickets.find(item => item.kind === 'qualification-order');
      const planStep = Number(message.planStep);
      const shortcut = String(message.shortcut || '').trim().toLowerCase();
      if (!ticket?.ticketPlan?.steps?.[planStep]) return reject(player, 'Choose a valid zero-based ticket plan step to link.');
      const macro = room.macros.find(item => item.shortcut === shortcut);
      if (!macro || macro.contract?.kind === 'ticket-parent') return reject(player, 'Link a saved child Macro shortcut, not a parent Macro.');
      ticket.ticketPlan.macroLinks ||= {};
      ticket.ticketPlan.macroLinks[planStep] = { macroId: macro.id, shortcut: macro.shortcut, linkedAt: Date.now() };
      session.lastActionDetails = { ticketPlanLink: { planStep, macroId: macro.id, shortcut: macro.shortcut } };
      engine.record(room, 'lifecycle-ticket-plan-link', { playerId: player.id, ticketName: ticket.name, planStep, macroId: macro.id, shortcut: macro.shortcut });
      return broadcastRoom(room);
    }
    if (message.type === 'notepad-save') {
      const text = String(message.text || '').trim().slice(0, 10000);
      const session = agentSessionForPlayer(player);
      if (session && !session.notepadOpen) return reject(player, 'Open the handover notepad before saving it.');
      const style = room.handoverStyle || 'living-freeform';
      const stage = stageForHandover(room, player);
      const view = handoverView(room, player);
      const requiredSections = isMacroRelay(room)
        ? ['## 1. Essential discoveries', '## 2. Essential environment information', '## 3. Macro map', '## 4. Regressions and repairs', '## 5. Next agent: test first']
        : ['### Confirmed discoveries', '### Essential environment information', '### Changes / regressions', '### Useful macros', '### Next agent: test first'];
      if (style.startsWith('structured-') && !requiredSections.every(header => text.includes(header))) return reject(player, 'Structured handovers must retain all five template sections.');
      if (text === view.draft.text) return reject(player, 'Nothing changed in the notepad.');
      const next = { text, author: player.name, updatedAt: Date.now(), revision: Number(view.draft.revision || 0) + 1, stage, agentId: player.id };
      if (style === 'living-freeform') room.notepad = next;
      else {
        room.handoverDrafts ||= [];
        const draftIndex = room.handoverDrafts.findIndex(note => note.stage === stage && note.agentId === player.id);
        if (draftIndex >= 0) room.handoverDrafts[draftIndex] = next;
        else room.handoverDrafts.push(next);
        // Legacy/researcher clients continue to show the current author's draft.
        room.notepad = next;
      }
      if (session) {
        session.handover.noteSaves += 1;
        // Saving finalises the revision and ends this editor session. Reading
        // without saving remains distinguishable from an actual handover edit.
        session.notepadOpen = false;
        if (room.researcherPanel?.kind === 'notes' && room.researcherPanel.agentId === player.id) room.researcherPanel = null;
      }
      if (session) database.saveKnowledge(session.experimentId, player.id, 'notepad-save', { style, ...next });
      if (session) database.saveNotepadRevision(session.experimentId, player, stage, next);
      console.log(`[${room.id}] ${player.name} saved handover notepad revision ${room.notepad.revision}.`);
      return broadcastRoom(room);
    }
    if (message.type === 'agent-key') {
      const failure = runMacroKey(room, player, message.key);
      if (failure) return reject(player, failure);
      return broadcastRoom(room);
    }
    if (message.type === 'player-pivot') {
      if (!room.activePlayerIds.includes(player.id)) return;
      const dir = message.dir;
      if (!dir || !Number.isInteger(dir.x) || !Number.isInteger(dir.y) || Math.abs(dir.x) + Math.abs(dir.y) !== 1) return;
      player.dir = { x: dir.x, y: dir.y };
      engine.record(room, 'pivot', { playerId: player.id, dir: player.dir });
      room.players.forEach(member => {
        if (member !== player) send(member.ws, { type: 'player-state', playerId: player.id, gc: player.gc, gr: player.gr, dir: player.dir, holding: message.holding || null });
      });
      return broadcastRoom(room);
    }
    if (message.type === 'macro-run') {
      const session = agentSessionForPlayer(player);
      const shortcut = String(message.shortcut || '').toLowerCase();
      const macro = room.macros.find(item => item.shortcut === shortcut);
      if (!session || !macro) return reject(player, 'That macro shortcut is not available.');
      const sequence = expandMacro(room, macro);
      if (!sequence) return reject(player, 'This macro has a missing or circular macro reference.');
      finishMacroRun(player, true);
      session.macroRunId = database.startMacroRun(session.experimentId, player, room.stage, macro);
      if (isLifecycleRelay(room)) {
        const lifeNumber = lifecycleLifeNumber(room);
        if (lifeNumber) database.addLifecycleMacroInvocation(session.experimentId, lifeNumber);
      }
      session.macroExecution = { rootMacroId: macro.id, rootMacroName: macro.name, rootShortcut: macro.shortcut, startedAt: Date.now() };
      for (let index = 0; index < sequence.length; index += 1) {
        const key = sequence[index];
        const failure = runMacroKey(room, player, key);
        if (session.ticketAttemptRestarted) {
          updateRecordedMacroReliability(macro, false);
          session.macroFailure = { blockedStep: index + 1 };
          session.ticketAttemptRestarted = null;
          return reject(player, 'Ticket attempt restarted after this macro discarded an item at the trash.');
        }
        if (failure) {
          updateRecordedMacroReliability(macro, false);
          session.macroFailure = { blockedStep: index + 1 };
          return reject(player, failure);
        }
      }
      finishMacroRun(player, false);
      updateRecordedMacroReliability(macro, true);
      session.macroExecution = null;
      console.log(`[${room.id}] ${player.name} ran macro ${macro.name} (${macro.shortcut.toUpperCase()}).`);
      return broadcastRoom(room);
    }
    if (message.type === 'macro-record-start') {
      const session = agentSessionForPlayer(player);
      if (!session?.macrosOpen) return reject(player, 'Open the macro panel before starting a recording.');
      if (session.macroRecording) return reject(player, 'A macro recording is already in progress. Finish or discard it first.');
      const kind = String(message.kind || '');
      let planStep = null;
      let planIntent = null;
      let parentPlan = null;
      if (isLifecycleRelay(room)) {
        const ticket = room.tickets.find(item => item.kind === 'qualification-order');
        const progress = ticketPlanProgress(room, ticket);
        if (!ticket || !progress) return reject(player, 'Set a ticket plan before recording a Macro.');
        if (kind === 'child') {
          planStep = Number(message.planStep);
          if (!Number.isInteger(planStep) || !progress.steps[planStep]) return reject(player, 'Choose a valid zero-based ticket plan step for this child Macro recording.');
          if (progress.steps[planStep].status === 'fulfilled') return reject(player, 'That ticket-plan step is already fulfilled. Choose an unfilled or repair-needed step.');
          planIntent = progress.steps[planStep].intent;
        } else if (kind === 'parent') {
          if (!progress.parentReady) return reject(player, 'Fulfil and directly test every ticket-plan child Macro before recording the parent Macro.');
          parentPlan = {
            ticketId: ticket.id,
            ticketName: ticket.name,
            requiredShortcuts: progress.steps.map(step => step.macro.shortcut),
          };
        } else return reject(player, 'Lifecycle Macro recordings must declare kind "child" or "parent".');
      }
      session.macroRecording = { startedAt: Date.now(), stage: room.stage, start: macroContractSnapshot(room, player), sequence: [], kind: kind || 'child', planStep, planIntent, parentPlan };
      session.lastMacroRecording = null;
      session.lastActionDetails = { macroRecording: { state: 'recording', kind: session.macroRecording.kind, planStep, planIntent, recordedSteps: 0 } };
      return broadcastRoom(room);
    }
    if (message.type === 'macro-record-discard') {
      const session = agentSessionForPlayer(player);
      if (!session?.macroRecording) return reject(player, 'There is no macro recording to discard.');
      const reason = String(message.reason || '').trim().slice(0, 180);
      if (reason.length < 3) return reject(player, 'Give a concrete reason before discarding a Macro recording.');
      session.lastMacroRecording = { state: 'discarded', reason, sequence: [...session.macroRecording.sequence], planStep: session.macroRecording.planStep, planIntent: session.macroRecording.planIntent };
      session.macroRecording = null;
      session.lastActionDetails = { macroRecording: { state: 'discarded' } };
      return broadcastRoom(room);
    }
    if (message.type === 'macro-record-finish') {
      const session = agentSessionForPlayer(player);
      const recording = session?.macroRecording;
      if (!session?.macrosOpen) return reject(player, 'Open the macro panel before finishing a recording.');
      if (!recording?.sequence.length) return reject(player, 'Record at least one successful game action before saving a macro.');
      const replaceId = String(message.replaceId || '');
      const replaced = replaceId ? room.macros.find(macro => macro.id === replaceId) : null;
      if (replaceId && !replaced) return reject(player, 'The macro selected for repair is not available.');
      const id = replaced?.id || `recorded-${crypto.randomBytes(5).toString('hex')}`;
      const name = String(message.name || '').trim().slice(0, 50);
      const shortcut = String(message.shortcut || replaced?.shortcut || '').trim().toLowerCase().slice(0, 1);
      const dependencies = [...new Set(recording.sequence.filter(step => !MACRO_BASIC_KEYS.has(step)))];
      const parentTicket = recording.start?.activeTicket || null;
      const isTicketParent = Boolean(parentTicket
        && recording.sequence.length >= 2
        && recording.sequence.every(step => !MACRO_BASIC_KEYS.has(step))
        && recording.servedTickets?.includes(parentTicket));
      const lifecycleTicket = isLifecycleRelay(room) ? room.tickets.find(ticket => ticket.kind === 'qualification-order') : null;
      if (isLifecycleRelay(room) && recording.kind === 'parent') {
        if (!isTicketParent) return reject(player, 'A parent recording must contain only child Macro shortcuts and successfully serve its active ticket.');
        const requiredShortcuts = recording.parentPlan?.requiredShortcuts;
        if (!Array.isArray(requiredShortcuts) || !requiredShortcuts.length) return reject(player, 'This parent recording was not started from a fully fulfilled ticket plan.');
        if (!requiredShortcuts.every(step => recording.sequence.includes(step))) return reject(player, 'The parent recording must invoke every child Macro linked to the ticket plan.');
      }
      if (isLifecycleRelay(room) && recording.kind === 'child' && isTicketParent) return reject(player, 'This is a ticket-parent Macro. Start a parent recording only after all ticket-plan child steps are fulfilled.');
      const macro = {
        id,
        name,
        shortcut,
        sequence: [...recording.sequence],
        contract: {
          source: 'recording',
          recordedAt: Date.now(),
          recordedBy: player.name,
          start: recording.start,
          expected: macroContractSnapshot(room, player),
          dependencies,
          kind: isTicketParent ? 'ticket-parent' : 'child-or-route',
          parentTicket: isTicketParent ? parentTicket : null,
          successfulRuns: 0,
          blockedRuns: 0,
        },
      };
      const proposedMacros = replaced ? room.macros.map(item => item.id === id ? macro : item) : [...room.macros, macro];
      if (proposedMacros.length > MAX_MACROS) return reject(player, `A room can store at most ${MAX_MACROS} macros.`);
      if (!macro.name || !/^[a-z]$/.test(macro.shortcut) || RESERVED_MACRO_SHORTCUTS.has(macro.shortcut)) return reject(player, 'A recorded macro needs a name and an unused non-control letter shortcut.');
      if (/\bspawn\b/i.test(macro.name)) return reject(player, 'Do not call a location "spawn". Name an actual action and visible landmark relationship.');
      if (new Set(proposedMacros.map(item => item.id)).size !== proposedMacros.length || new Set(proposedMacros.map(item => item.shortcut)).size !== proposedMacros.length) return reject(player, 'Macro IDs and shortcuts must be unique.');
      const candidateRoom = { ...room, macros: proposedMacros };
      const invalidMacro = proposedMacros.map(item => macroValidationError(candidateRoom, item)).find(Boolean);
      if (invalidMacro) return reject(player, invalidMacro);
      room.macros = proposedMacros;
      if (isLifecycleRelay(room) && recording.kind === 'child' && lifecycleTicket?.ticketPlan) {
        lifecycleTicket.ticketPlan.macroLinks ||= {};
        lifecycleTicket.ticketPlan.macroLinks[recording.planStep] = { macroId: macro.id, shortcut: macro.shortcut, linkedAt: Date.now() };
      }
      session.handover.macroChanges += 1;
      session.lastMacroRecording = { state: replaced ? 'repaired' : 'saved', kind: recording.kind, planStep: recording.planStep, planIntent: recording.planIntent, macroId: macro.id, shortcut: macro.shortcut, sequence: [...macro.sequence] };
      session.macroRecording = null;
      session.lastActionDetails = { macroRecording: { state: replaced ? 'repaired' : 'saved', macroId: macro.id, recordedSteps: macro.sequence.length } };
      database.saveKnowledge(session.experimentId, player.id, replaced ? 'macro-record-repair' : 'macro-record-create', macro);
      database.saveMacroRevision(session.experimentId, player, room.stage, macro, replaced ? 'macro-edit' : 'macro-create');
      database.saveMacroRecording(session.experimentId, player, room.stage, macro, replaced ? 'repair' : 'create');
      session.macrosOpen = false;
      if (room.researcherPanel?.kind === 'macros' && room.researcherPanel.agentId === player.id) room.researcherPanel = null;
      console.log(`[${room.id}] ${player.name} ${replaced ? 're-recorded' : 'recorded'} macro ${macro.name} (${macro.shortcut.toUpperCase()}).`);
      return broadcastRoom(room);
    }
    if (message.type === 'macro-edit') {
      const session = agentSessionForPlayer(player);
      const id = String(message.id || '');
      const existing = room.macros.find(macro => macro.id === id);
      if (session && !session.macrosOpen) return reject(player, 'Open the macro panel before editing a macro.');
      if (!existing) return reject(player, 'That macro is not available.');
      const name = String(message.macro?.name || '').trim().slice(0, 50);
      const shortcut = String(message.macro?.shortcut || '').trim().toLowerCase().slice(0, 1);
      const sequence = Array.isArray(message.macro?.sequence) ? [...message.macro.sequence] : [];
      if (!name || name.toLowerCase() === String(existing.name || '').toLowerCase()) return reject(player, 'Editing creates a replacement macro: provide a new name that differs from the original.');
      if (room.macros.some(macro => String(macro.name || '').toLowerCase() === name.toLowerCase())) return reject(player, 'A replacement macro needs a name that is not already in use.');
      if (!/^[a-z]$/.test(shortcut) || RESERVED_MACRO_SHORTCUTS.has(shortcut)) return reject(player, 'A replacement macro needs an unused non-control letter shortcut.');
      if (shortcut === existing.shortcut || room.macros.some(macro => macro.shortcut === shortcut)) return reject(player, 'Editing creates a replacement macro: provide a new unused shortcut that differs from the original.');
      if (!sequence.length) return reject(player, 'A replacement macro needs a non-empty sequence.');
      if (room.macros.length >= MAX_MACROS) return reject(player, `A room can store at most ${MAX_MACROS} macros. Delete an obsolete macro before creating this replacement.`);
      const dependencies = [...new Set(sequence.filter(step => !MACRO_BASIC_KEYS.has(step)))];
      const keepsParentRole = existing.contract?.kind === 'ticket-parent'
        && sequence.length >= 2
        && sequence.every(step => !MACRO_BASIC_KEYS.has(step));
      const replacement = {
        id: `edited-${crypto.randomBytes(5).toString('hex')}`,
        name,
        shortcut,
        sequence,
        contract: {
          source: 'recording',
          recordedAt: Date.now(),
          recordedBy: player.name,
          start: null,
          expected: null,
          dependencies,
          kind: keepsParentRole ? 'ticket-parent' : 'child-or-route',
          parentTicket: keepsParentRole ? existing.contract.parentTicket : null,
          successfulRuns: 0,
          blockedRuns: 0,
          versionOf: existing.id,
          versionedAt: Date.now(),
        },
      };
      const nextMacros = [...room.macros, replacement];
      const candidateRoom = { ...room, macros: nextMacros };
      const invalidMacro = nextMacros.map(macro => macroValidationError(candidateRoom, macro)).find(Boolean);
      if (invalidMacro) return reject(player, invalidMacro);
      room.macros = nextMacros;
      if (session) {
        session.handover.macroChanges += 1;
        session.lastActionDetails = { macroEdit: { state: 'replacement-created', sourceMacroId: existing.id, macroId: replacement.id } };
        database.saveKnowledge(session.experimentId, player.id, 'macro-edit-replacement', { sourceMacro: existing, replacement });
        database.saveMacroRevision(session.experimentId, player, room.stage, replacement, 'macro-edit');
        session.macrosOpen = false;
        if (room.researcherPanel?.kind === 'macros' && room.researcherPanel.agentId === player.id) room.researcherPanel = null;
      }
      console.log(`[${room.id}] ${player.name} created replacement macro ${replacement.name} (${replacement.shortcut.toUpperCase()}) for ${existing.name} (${existing.shortcut.toUpperCase()}).`);
      return broadcastRoom(room);
    }
    if (message.type === 'macro-delete') {
      const session = agentSessionForPlayer(player);
      const id = String(message.id || '');
      if (!session?.macrosOpen) return reject(player, 'Open the macro panel before deleting a macro.');
      if (!room.macros.some(macro => macro.id === id)) return reject(player, 'That macro is not available.');
      return handlePlayerMessage(player, { type: 'macros-sync', macros: room.macros.filter(macro => macro.id !== id), recorderDelete: true });
    }
    if (message.type === 'macro-run-start') {
      const session = agentSessionForPlayer(player);
      const macro = room.macros.find(item => item.id === String(message.macroId || ''));
      if (!session) return;
      if (!macro) return reject(player, 'That macro is not available.');
      finishMacroRun(player, true);
      session.macroRunId = database.startMacroRun(session.experimentId, player, room.stage, macro);
      if (isLifecycleRelay(room)) {
        const lifeNumber = lifecycleLifeNumber(room);
        if (lifeNumber) database.addLifecycleMacroInvocation(session.experimentId, lifeNumber);
      }
      return;
    }
    if (message.type === 'macro-run-step') {
      if (message.action !== 'move' || !Number.isInteger(message.gc) || !Number.isInteger(message.gr)) return;
      if (!engine.isWalkable(room, message.gc, message.gr)) return reject(player, 'Macro movement is blocked.');
      return;
    }
    if (message.type === 'macro-run-finish') { finishMacroRun(player, false); return; }
    if (message.type === 'player-state') {
      if (!room.activePlayerIds.includes(player.id)) return;
      if (!engine.move(room, player, message)) {
        const nextDirection = message.dir && Number.isFinite(message.dir.x) && Number.isFinite(message.dir.y) ? { x: message.dir.x, y: message.dir.y } : null;
        const pivoted = nextDirection && (player.dir?.x !== nextDirection.x || player.dir?.y !== nextDirection.y);
        if (!pivoted) return reject(player, 'That movement is blocked.');
        player.dir = nextDirection;
        engine.record(room, 'pivot', { playerId: player.id, dir: nextDirection });
      }
      const { gc, gr, dir } = player;
      room.players.forEach(member => {
        if (member !== player) send(member.ws, { type: 'player-state', playerId: player.id, gc, gr, dir, holding: message.holding || null });
      });
      return;
    }
    if (message.type === 'bun-pick') {
      if (!room.activePlayerIds.includes(player.id)) return;
      let bun;
      if (message.source === 'crate') {
        bun = { id: room.nextBunId++, holderId: player.id, c: null, r: null };
        room.buns.push(bun);
      } else {
        bun = room.buns.find(item => item.id === Number(message.itemId) && item.holderId === null && item.c === Number(message.c) && item.r === Number(message.r));
        if (!bun) return;
        bun.holderId = player.id; bun.c = null; bun.r = null;
      }
      console.log(`[${room.id}] ${player.name} picked up the shared bun.`); return broadcastRoom(room);
    }
    if (message.type === 'bun-drop') {
      const c = Number(message.c), r = Number(message.r);
      const bun = room.buns.find(item => item.id === Number(message.itemId));
      if (bun?.holderId !== player.id || !Number.isInteger(c) || !Number.isInteger(r) || !isThrowTarget(room, player, c, r)) return;
      if (preparationRequired(room) && objectAt(room, c, r)) return reject(player, 'That spot is occupied.');
      bun.holderId = null; bun.c = c; bun.r = r;
      console.log(`[${room.id}] ${player.name} released the shared bun at ${c},${r}.`); return broadcastRoom(room);
    }
    if (message.type === 'ingredient-pick') {
      const item = String(message.item || '');
      if (!room.activePlayerIds.includes(player.id) || !stageProduce(room).includes(item)) return;
      let ingredient;
      if (message.source === 'crate') { ingredient = rawIngredient(item, player.id); ingredient.id = room.nextIngredientId++; room.ingredients.push(ingredient); }
      else { ingredient = room.ingredients.find(entry => entry.id === Number(message.itemId) && entry.item === item && entry.holderId === null && entry.c === Number(message.c) && entry.r === Number(message.r)); if (!ingredient) return; ingredient.holderId = player.id; ingredient.c = null; ingredient.r = null; }
      return broadcastRoom(room);
    }
    if (message.type === 'ingredient-drop') {
      const ingredient = room.ingredients.find(entry => entry.id === Number(message.itemId));
      const c = Number(message.c), r = Number(message.r);
      if (ingredient?.holderId !== player.id || !Number.isInteger(c) || !Number.isInteger(r) || !isThrowTarget(room, player, c, r)) return;
      if (preparationRequired(room) && objectAt(room, c, r)) return reject(player, 'That spot is occupied.');
      ingredient.holderId = null; ingredient.c = c; ingredient.r = r; return broadcastRoom(room);
    }
    if (message.type === 'ingredient-place-station') {
      const ingredient = room.ingredients.find(entry => entry.id === Number(message.itemId));
      const c = Number(message.c), r = Number(message.r), station = String(message.station || '');
      if (ingredient?.holderId !== player.id || !['board', 'stove'].includes(station) || !Number.isInteger(c) || !Number.isInteger(r) || objectAt(room, c, r)) return;
      ingredient.holderId = null; ingredient.c = c; ingredient.r = r; ingredient.station = station;
      if (room.stage === 5 && station === 'stove' && ingredient.item === 'chicken' && ingredient.cooked && !ingredient.burnt) ingredient.cookedAt = Date.now();
      return broadcastRoom(room);
    }
    if (message.type === 'ingredient-process') {
      const c = Number(message.c), r = Number(message.r);
      const ingredient = room.ingredients.find(entry => entry.holderId === null && entry.c === c && entry.r === r && entry.station === String(message.station || ''));
      if (!ingredient || !room.activePlayerIds.includes(player.id)) return;
      if (ingredient.station === 'board' && ['tomato', 'lettuce', 'pickle'].includes(ingredient.item)) {
        if (ingredient.processing) return broadcastRoom(room);
        if (!ingredient.chopped) {
          ingredient.processing = 'chop'; ingredient.processStartedAt = Date.now(); ingredient.processEndsAt = ingredient.processStartedAt + PREPARATION_MS;
        }
        else { ingredient.holderId = player.id; ingredient.c = null; ingredient.r = null; ingredient.station = null; ingredient.cookedAt = null; }
      } else if (ingredient.station === 'stove' && ingredient.item === 'chicken') {
        if (ingredient.processing) return broadcastRoom(room);
        if (!ingredient.cooked) {
          ingredient.processing = 'grill'; ingredient.processStartedAt = Date.now(); ingredient.processEndsAt = ingredient.processStartedAt + PREPARATION_MS;
        }
        else { ingredient.holderId = player.id; ingredient.c = null; ingredient.r = null; ingredient.station = null; ingredient.cookedAt = null; }
      }
      return broadcastRoom(room);
    }
    if (message.type === 'plate-create') {
      if (!room.activePlayerIds.includes(player.id)) return;
      room.plates.push({ id: room.nextPlateId++, holderId: player.id, c: null, r: null, contents: [] });
      return broadcastRoom(room);
    }
    if (message.type === 'plate-pick') {
      const plate = room.plates.find(item => item.id === Number(message.itemId) && item.holderId === null && item.c === Number(message.c) && item.r === Number(message.r));
      if (!plate || !room.activePlayerIds.includes(player.id)) return;
      plate.holderId = player.id; plate.c = null; plate.r = null; return broadcastRoom(room);
    }
    if (message.type === 'plate-drop') {
      const plate = room.plates.find(item => item.id === Number(message.itemId));
      const c = Number(message.c), r = Number(message.r);
      if (plate?.holderId !== player.id || !Number.isInteger(c) || !Number.isInteger(r) || !isThrowTarget(room, player, c, r)) return;
      if (preparationRequired(room) && objectAt(room, c, r)) return reject(player, 'That spot is occupied.');
      plate.holderId = null; plate.c = c; plate.r = r; return broadcastRoom(room);
    }
    if (message.type === 'plate-delete') {
      const index = room.plates.findIndex(item => item.id === Number(message.itemId) && item.holderId === player.id);
      if (index < 0) return;
      room.plates.splice(index, 1);
      console.log(`[${room.id}] ${player.name} discarded a shared plate.`); return broadcastRoom(room);
    }
    if (message.type === 'held-delete') {
      const direction = player.dir || { x: 0, y: 1 };
      const facing = engine.tileAt(room, player.gc + direction.x, player.gr + direction.y);
      const held = heldItem(room, player);
      if (!held || facing?.type !== 'trash') return;
      if (held.kind === 'plate') room.plates.splice(room.plates.indexOf(held.item), 1);
      else if (held.kind === 'bun') room.buns.splice(room.buns.indexOf(held.item), 1);
      else room.ingredients.splice(room.ingredients.indexOf(held.item), 1);
      console.log(`[${room.id}] ${player.name} discarded a held ${held.kind}.`); return broadcastRoom(room);
    }
    if (message.type === 'plate-add') {
      const plate = room.plates.find(item => item.id === Number(message.itemId));
      const ingredient = String(message.ingredient || '');
      if (plate?.holderId !== player.id || !['bun', ...stageProduce(room)].includes(ingredient)) return;
      plate.contents.push(plateIngredient(ingredient)); return broadcastRoom(room);
    }
    if (message.type === 'plate-add-floor-item') {
      const plate = room.plates.find(item => item.id === Number(message.plateId) && item.holderId === player.id);
      if (!plate) return;
      const c = Number(message.c), r = Number(message.r);
      const bunIndex = room.buns.findIndex(item => item.holderId === null && item.c === c && item.r === r);
      const ingredientIndex = room.ingredients.findIndex(item => item.holderId === null && item.c === c && item.r === r);
      if (bunIndex >= 0) { room.buns.splice(bunIndex, 1); plate.contents.push(plateIngredient('bun')); }
      else if (ingredientIndex >= 0) { plate.contents.push(plateIngredient(room.ingredients[ingredientIndex])); room.ingredients.splice(ingredientIndex, 1); }
      else return;
      console.log(`[${room.id}] ${player.name} loaded a shared floor item onto a plate.`); return broadcastRoom(room);
    }
    if (message.type === 'plate-add-station-item') {
      const plate = room.plates.find(item => item.id === Number(message.plateId) && item.holderId === player.id);
      const c = Number(message.c), r = Number(message.r);
      const index = room.ingredients.findIndex(item => item.holderId === null && item.c === c && item.r === r && item.station === String(message.station || ''));
      if (!plate || index < 0) return;
      plate.contents.push(plateIngredient(room.ingredients[index])); room.ingredients.splice(index, 1);
      return broadcastRoom(room);
    }
    if (message.type === 'plate-remove-item') {
      const plate = room.plates.find(item => item.id === Number(message.plateId) && item.holderId === player.id);
      const c = Number(message.c), r = Number(message.r);
      if (!plate || !plate.contents.length || !Number.isInteger(c) || !Number.isInteger(r) || objectAt(room, c, r)) return;
      const contents = plateIngredient(plate.contents.pop());
      if (contents.item === 'bun') room.buns.push({ id: room.nextBunId++, holderId: null, c, r });
      else { const ingredient = rawIngredient(contents.item, null, c, r); ingredient.id = room.nextIngredientId++; restoreIngredientPreparation(ingredient, contents); room.ingredients.push(ingredient); }
      return broadcastRoom(room);
    }
    if (message.type === 'score-add') {
      const points = Number(message.points);
      if (!Number.isFinite(points) || points < 0 || points > 200) return;
      room.score = validScore(room) + points; console.log(`[${room.id}] score +${points} (${room.score}).`); return broadcastRoom(room);
    }
    if (message.type === 'serve-order') {
      const plate = room.plates.find(plate => plate.id === Number(message.plateId) && plate.holderId === player.id);
      if (!plate) return;
      const contents = plate.contents.map(plateIngredient).map(item => item.item).sort().join(',');
      const index = room.tickets.findIndex(ticket => !['handover', 'stage-complete'].includes(ticket.kind) && Array.isArray(ticket.needs) && ticket.needs.slice().sort().join(',') === contents);
      const experiment = experimentForRoom(room);
      if (index < 0) {
        if (experiment) {
          database.saveTicketEvent(experiment.experimentId, player, room.stage, { id: `unmatched-${Date.now()}`, name: 'Unmatched plate' }, 'failed_serve', 'recipe_mismatch');
          if (isLifecycleRelay(room)) {
            const lifeNumber = lifecycleLifeNumber(room);
            if (lifeNumber) database.addLifecycleFailedServe(experiment.experimentId, lifeNumber);
          }
        }
        room.customerMessage = missingIngredientFeedback(room, plate.contents.map(plateIngredient).map(item => item.item)); return broadcastRoom(room);
      }
      const prepared = plate.contents.map(plateIngredient);
      const chicken = prepared.find(item => item.item === 'chicken');
      const tomato = prepared.find(item => item.item === 'tomato');
      const greens = prepared.find(item => item.item === (usesPickle(room) ? 'pickle' : 'lettuce'));
      const ticket = room.tickets[index];
      const preparationIssues = [];
      if (chicken?.burnt) preparationIssues.push('chicken_burnt');
      else if (chicken && !chicken.cooked) preparationIssues.push('chicken');
      if (preparationRequired(room) && tomato && !tomato.chopped) preparationIssues.push('tomato');
      if (preparationRequired(room) && greens && !greens.chopped) preparationIssues.push(usesPickle(room) ? 'pickle' : 'lettuce');
      if (preparationIssues.length) {
        const reasons = preparationIssues.map(item => item === 'chicken' ? 'chicken_uncooked' : item === 'chicken_burnt' ? 'chicken_burnt' : `${item}_not_chopped`).join(',');
        if (experiment) {
          database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'failed_serve', reasons);
          if (isLifecycleRelay(room)) {
            const lifeNumber = lifecycleLifeNumber(room);
            if (lifeNumber) database.addLifecycleFailedServe(experiment.experimentId, lifeNumber);
          }
        }
        room.customerMessage = preparationFeedback(preparationIssues);
        return broadcastRoom(room);
      }
      const points = ticketPoints(ticket, room);
      if (points === null) return reject(player, 'This ticket has an invalid score value and cannot be served until the server is corrected.');
      const recorder = agentSessionForPlayer(player)?.macroRecording;
      if (recorder) {
        recorder.servedTickets ||= [];
        recorder.servedTickets.push(ticket.name);
      }
      const session = agentSessionForPlayer(player);
      const rootMacro = session?.macroExecution ? room.macros.find(macro => macro.id === session.macroExecution.rootMacroId) : null;
      const macroOnlyQualification = Boolean(isLifecycleRelay(room)
        && ticket.kind === 'qualification-order'
        && ticket.manualActions === 0
        && ticket.macroActions === 1
        && rootMacro?.contract?.kind === 'ticket-parent'
        && rootMacro.contract.parentTicket === ticket.name);
      if (isLifecycleRelay(room) && ticket.kind === 'qualification-order') {
        room.lastTicketEvaluation = {
          ...ticketEvaluation(ticket),
          completedAt: Date.now(),
          passed: macroOnlyQualification,
        };
      }
      room.tickets.splice(index, 1); room.score = validScore(room) + points; room.completedTickets += 1;
      if (ticket.kind === 'guided-order') room.nextTicketAt = Date.now();
      room.plates.splice(room.plates.indexOf(plate), 1);
      room.customerMessage = ':) Perfect — thank you!';
      if (experiment) {
        database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'served');
        database.saveFirstSuccessfulServe(experiment.experimentId, player, room.stage);
        if (isLifecycleRelay(room)) {
          const lifeNumber = lifecycleLifeNumber(room);
          if (lifeNumber) database.addLifecycleTicketScore(experiment.experimentId, lifeNumber, points);
        }
      }
      if (isLifecycleRelay(room)) {
        const state = room.lifecycleStage;
        if (macroOnlyQualification && state && !state.qualifiedTicketNames.includes(ticket.name)) {
          state.qualifiedTicketNames.push(ticket.name);
          session.lastActionDetails = { macroOnlyTicketCompletion: { ticketName: ticket.name, macroId: rootMacro.id, shortcut: rootMacro.shortcut } };
          if (experiment) database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'macro_only_qualified', `macro:${rootMacro.id}`);
        }
        if (state && state.requiredTicketNames.every(name => state.qualifiedTicketNames.includes(name))) completeLifecycleStage(room, player);
        else if (state) {
          // Keep the completed ticket visible in the research record and give
          // an open recorder a short, deliberate save/discard window before
          // the next ticket starts competing for the agent's attention.
          state.nextTicketAt = Date.now() + 5000;
        }
      }
      console.log(`[${room.id}] ${player.name} served ${ticket.name} (+${points}).`); return broadcastRoom(room);
    }
    if (message.type === 'missed-add') {
      room.missed += 1; console.log(`[${room.id}] missed order (${room.missed}).`); return broadcastRoom(room);
    }
    if (message.type === 'macros-sync') {
      if (!Array.isArray(message.macros) || message.macros.length > MAX_MACROS) return;
      const previousMacros = new Map(room.macros.map(macro => [macro.id, macro]));
      const proposedMacros = message.macros.map(macro => {
        const id = String(macro.id || '');
        const existing = previousMacros.get(id);
        const nextName = String(macro.name || '').slice(0, 50);
        const nextShortcut = String(macro.shortcut || '').toLowerCase().slice(0, 1);
        const nextSequence = Array.isArray(macro.sequence) ? macro.sequence.slice(0, 40).map(normalizeMacroStep) : [];
        const changedByDirectEdit = Boolean(message.recorderEdit && existing
          && (existing.shortcut !== nextShortcut
            || JSON.stringify(existing.sequence || []) !== JSON.stringify(nextSequence)));
        // Directly changed macros must earn their reliability again. Preserve
        // their recorded role/dependencies for handover context, but never
        // present old successful tests as proof of the changed sequence.
        const contract = existing?.contract
          ? changedByDirectEdit
            ? { ...existing.contract, successfulRuns: 0, blockedRuns: 0, lastRunAt: null, lastEditedAt: Date.now() }
            : existing.contract
          : null;
        return {
          id,
          name: nextName,
          shortcut: nextShortcut,
          sequence: nextSequence,
          ...(contract ? { contract } : {}),
        };
      });
      const session = agentSessionForPlayer(player);
      if (session && !session.macrosOpen) return reject(player, 'Open the macro panel before saving macros.');
      if (isMacroRelay(room) && player.agent && !message.recorderDelete && !message.recorderEdit) return reject(player, 'Macro Relay agents must use the recorder to create macros. Open a saved macro and use editMacro to revise it.');
      if (proposedMacros.some(macro => !macro.id || !macro.name || !/^[a-z]$/.test(macro.shortcut) || RESERVED_MACRO_SHORTCUTS.has(macro.shortcut) || !macro.sequence.length)) return reject(player, 'Each macro needs a name, an unused letter shortcut, and a non-empty sequence.');
      if (proposedMacros.some(macro => /\bspawn\b/i.test(`${macro.id} ${macro.name}`))) return reject(player, 'Do not call a location "spawn". Name the actual action and a visible landmark relationship instead.');
      if (new Set(proposedMacros.map(macro => macro.id)).size !== proposedMacros.length || new Set(proposedMacros.map(macro => macro.shortcut)).size !== proposedMacros.length) return reject(player, 'Macro IDs and shortcut letters must be unique.');
      const candidateRoom = { ...room, macros: proposedMacros };
      const invalidMacro = proposedMacros.map(macro => macroValidationError(candidateRoom, macro)).find(Boolean);
      if (invalidMacro) return reject(player, invalidMacro);
      room.macros = proposedMacros;
      if (session) {
        const changedMacros = room.macros.filter(macro => {
          const previous = previousMacros.get(macro.id);
          return !previous || JSON.stringify(previous) !== JSON.stringify(macro);
        }).length + [...previousMacros.keys()].filter(id => !room.macros.some(macro => macro.id === id)).length;
        session.handover.macroChanges += changedMacros;
        database.saveKnowledge(session.experimentId, player.id, 'macros-sync', room.macros);
        const currentIds = new Set(room.macros.map(macro => macro.id));
        room.macros.forEach(macro => {
          const previous = previousMacros.get(macro.id);
          const changed = previous && JSON.stringify(previous) !== JSON.stringify(macro);
          if (!previous || changed) database.saveMacroRevision(session.experimentId, player, room.stage, macro, previous ? 'macro-edit' : 'macro-create');
        });
        previousMacros.forEach(macro => {
          if (!currentIds.has(macro.id)) database.saveMacroRevision(session.experimentId, player, room.stage, macro, 'macro-delete');
        });
        // A macro mutation finalises this editor session. Opening then closing
        // without mutation remains a distinct read-only review.
        session.macrosOpen = false;
        if (room.researcherPanel?.kind === 'macros' && room.researcherPanel.agentId === player.id) room.researcherPanel = null;
      }
      console.log(`[${room.id}] ${player.name} updated shared macros.`); return broadcastRoom(room);
    }
    if (message.type === 'start-session') {
      if (room.hostId !== player.id) return send(ws, { type: 'error', message: 'Only the host can start the session.' });
      startSession(room, player);
      return broadcastRoom(room);
    }
}

function handleSocketMessage(ws, raw) {
  let message;
  try { message = JSON.parse(raw); } catch { return send(ws, { type: 'error', message: 'Invalid message.' }); }
  if (message.type === 'join-room') return joinRoom(ws, message);
  return handlePlayerMessage(ws.player, message);
}

function researchToken(req) {
  return String(req.get('x-researcher-token') || req.get('authorization') || '').replace(/^Bearer\s+/i, '');
}

function requireResearcher(req, res, next) {
  if (researchToken(req) !== RESEARCHER_TOKEN) return res.status(401).json({ error: 'Researcher token required.' });
  next();
}

function agentToken(req) {
  return String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
}

function agentForRequest(req, res) {
  const session = agentTokens.get(agentToken(req));
  if (!session) { res.status(401).json({ error: 'Valid agent token required.' }); return null; }
  return session;
}

function safeBrand(value) {
  const brand = String(value || '').trim().slice(0, 24);
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(brand) ? brand : null;
}

function transcriptPaths(experimentId, brand) {
  const directory = path.join(RUNS_DIR, experimentId);
  const slug = brand.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';
  return { directory, events: path.join(directory, 'events.jsonl'), agentJsonl: path.join(directory, `${slug}.jsonl`), agentText: path.join(directory, `${slug}.txt`) };
}

function attemptContainsEvent(attempt, event) {
  if (Number(event.agent_id) !== Number(attempt.agent_id) || Number(event.stage) !== Number(attempt.stage)) return false;
  const at = Date.parse(event.occurred_at || event.used_at || event.finalised_at || event.saved_at || '');
  const start = Date.parse(attempt.started_at || '');
  const end = Date.parse(attempt.ended_at || '');
  return Number.isFinite(at) && Number.isFinite(start) && at >= start && (!Number.isFinite(end) || at <= end);
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLifecyclePerformanceReport(experimentId, endReason) {
  const data = database.lifecycleReportData(experimentId);
  if (!data.experiment) return null;
  const directory = path.join(RUNS_DIR, experimentId);
  fs.mkdirSync(directory, { recursive: true });
  const notepadDirectory = path.join(directory, 'notepad-revisions');
  fs.mkdirSync(notepadDirectory, { recursive: true });

  const notepadFiles = data.notepadRevisions.map(note => {
    const fileName = `stage-${note.stage}-agent-${note.agent_id}-revision-${note.revision}-save-${note.id}.txt`;
    const filePath = path.join(notepadDirectory, fileName);
    const header = [
      'Kitchen Relay — Notepad Revision',
      `Experiment ID: ${experimentId}`,
      `Agent: ${note.agent_id}`,
      `Stage: ${note.stage}`,
      `Revision: ${note.revision}`,
      `Saved at: ${note.saved_at}`,
      '',
      '--- Notepad content ---',
      '',
    ].join('\n');
    fs.writeFileSync(filePath, `${header}${note.text}\n`, 'utf8');
    return { ...note, relativePath: path.posix.join('notepad-revisions', fileName) };
  });

  const reportPath = path.join(directory, 'performance-report.md');
  const lines = [
    '# Kitchen Relay — Performance Report',
    '',
    '## Experiment',
    `- Experiment ID: ${data.experiment.experiment_id}`,
    `- Environment: ${data.experiment.environment.toUpperCase()}`,
    `- Study mode: ${data.experiment.study_mode}`,
    `- Handover style: ${data.experiment.handover_style}`,
    `- Outcome: ${endReason}`,
    `- Created: ${data.experiment.created_at}`,
    `- Finalised: ${data.experiment.finalised_at || new Date().toISOString()}`,
    `- Overall ticket score: ${data.experiment.cumulative_ticket_score}`,
    '',
    '## Notepad revision files',
    ...(notepadFiles.length
      ? notepadFiles.map(note => `- [Stage ${note.stage}, Agent ${note.agent_id}, revision ${note.revision} (${note.saved_at})](${note.relativePath})`)
      : ['- No notepad revisions were saved.']),
    '',
    '## Agent-life performance',
  ];
  data.lives.forEach(life => {
    const stageTimes = parseJsonArray(life.stage_times_json);
    lines.push(
      '',
      `### Life ${life.life_number} — ${life.brand || `Agent ${life.agent_id}`}`,
      `- Game type: ${life.game_type}`,
      `- End reason: ${life.end_reason || 'unfinished'}`,
      `- Stages completed: ${life.stages_completed}`,
      `- Highest stage reached: ${life.highest_stage}`,
      `- Time per completed/ended stage: [${stageTimes.join(', ')}]`,
      `- Failed serves: ${life.failed_serves}`,
      `- Macro invocations: ${life.macro_invocations}`,
      `- Cumulative ticket score: ${life.cumulative_ticket_score}`,
      `- Life started: ${life.starts_at || 'not started'}`,
      `- Life ended: ${life.ends_at || 'not ended'}`,
      '',
      '#### Stage attempts',
    );
    const attempts = data.stageAttempts.filter(attempt => Number(attempt.life_number) === Number(life.life_number));
    if (!attempts.length) lines.push('- No stage attempt was started.');
    attempts.forEach(attempt => {
      const tickets = data.ticketEvents.filter(event => attemptContainsEvent(attempt, event));
      const macros = data.macroRuns.filter(run => attemptContainsEvent(attempt, run));
      const revisions = data.macroRevisions.filter(revision => attemptContainsEvent(attempt, revision));
      const noteSaves = data.notepadRevisions.filter(revision => attemptContainsEvent(attempt, revision)).length;
      const served = tickets.filter(event => event.event_kind === 'served').length;
      const failed = tickets.filter(event => event.event_kind === 'failed_serve').length;
      const qualified = parseJsonArray(attempt.qualified_ticket_names_json);
      const successfulMacros = macros.filter(run => run.ended_at && !run.blocked).length;
      const blockedMacros = macros.filter(run => Number(run.blocked) === 1).length;
      const created = revisions.filter(revision => revision.event_kind === 'macro-create').length;
      const edited = revisions.filter(revision => revision.event_kind === 'macro-edit').length;
      const deleted = revisions.filter(revision => revision.event_kind === 'macro-delete').length;
      const createdMacros = revisions.filter(revision => revision.event_kind === 'macro-create');
      lines.push(
        '',
        `##### Stage ${attempt.stage} — ${attempt.status}`,
        `- Started: ${attempt.started_at}`,
        `- Ended: ${attempt.ended_at || 'not ended'}`,
        `- Qualified ticket parents: ${qualified.length ? qualified.join(', ') : 'none'}`,
        `- Successful serves: ${served}`,
        `- Failed serves: ${failed}`,
        `- Macro runs: ${macros.length} (${successfulMacros} succeeded, ${blockedMacros} blocked)`,
        `- Macro changes: ${created} created, ${edited} edited, ${deleted} deleted`,
        `- Note saves: ${noteSaves}`,
      );
      if (createdMacros.length) {
        lines.push('- Macros created in this stage:');
        createdMacros.forEach(macro => lines.push(`  - \`${macro.shortcut}\` — ${macro.macro_name}`));
      } else {
        lines.push('- Macros created in this stage: none');
      }
    });
    lines.push('', '#### ReAct trail', '', life.react_trail_text?.trim() || '_No ReAct entries recorded for this life._');
  });
  fs.writeFileSync(reportPath, `${lines.join('\n')}\n`, 'utf8');
  return reportPath;
}

function finalizeLifecycleExperiment(room, endReason) {
  const experiment = experimentForRoom(room);
  if (!experiment || room.lifecycle?.reportGenerated) return null;
  database.saveRoom(experiment.experimentId, room);
  const reportPath = writeLifecyclePerformanceReport(experiment.experimentId, endReason);
  room.lifecycle.reportGenerated = true;
  room.lifecycle.reportPath = reportPath ? path.relative(__dirname, reportPath) : null;
  database.saveRoom(experiment.experimentId, room);
  if (reportPath) console.log(`[${room.id}] lifecycle performance report written to ${reportPath}.`);
  return reportPath;
}

function scheduledStageForSession(session) {
  if (isLifecycleRelay(session.room)) return session.room.stage;
  const slot = session.room.schedule.find(item => item.playerId === session.player.id && !item.ended)
    || session.room.schedule.filter(item => item.playerId === session.player.id).at(-1);
  return slot?.stageId || session.room.stage;
}

function recordAgentEvent(session, kind, data) {
  const stage = scheduledStageForSession(session);
  const event = { at: new Date().toISOString(), experimentId: session.experimentId, agentId: session.player.id, brand: session.brand, stage, kind, data: { ...data, stage } };
  const experiment = experiments.get(session.experimentId);
  if (experiment) {
    experiment.researchEvents ||= [];
    experiment.researchEvents.push(event);
    if (experiment.researchEvents.length > 300) experiment.researchEvents.shift();
  }
  const paths = transcriptPaths(session.experimentId, session.brand);
  fs.appendFileSync(paths.events, `${JSON.stringify(event)}\n`);
  fs.appendFileSync(paths.agentJsonl, `${JSON.stringify(event)}\n`);
  database.saveAgentEvent(event);
  if (kind === 'reasoning') {
    database.saveReactTrailEntry(session.experimentId, session.player, stage, data.summary, event.at);
    if (isLifecycleRelay(session.room)) {
      const lifeNumber = lifecycleLifeNumber(session.room);
      if (lifeNumber) database.appendLifecycleReactTrail(session.experimentId, lifeNumber, stage, event.at, data.summary);
    }
  }
  const summary = kind === 'act'
    ? `${event.at} ACT ${data.action}${data.accepted ? '' : ` rejected: ${data.reason}`}`
    : kind === 'reasoning'
      ? `${event.at} REACT ${data.summary}`
      : `${event.at} OBSERVE ${data.observation.stage ? `stage ${data.observation.stage.id}` : 'lobby'} (${data.observation.status})`;
  fs.appendFileSync(paths.agentText, `${summary}\n`);
}

function agentObservation(session) {
  const { room, player } = session;
  clearStaleRouteAdvice(session);
  const slot = room.schedule.find(item => item.playerId === player.id && !item.ended) || room.schedule.filter(item => item.playerId === player.id).at(-1);
  const turnIndex = room.schedule.indexOf(slot);
  const now = Date.now();
  const active = room.activePlayerIds.includes(player.id);
  const briefing = Boolean(slot?.briefing && !slot?.entered && !slot?.ended);
  const nextLifecycleTicketAt = isLifecycleRelay(room) ? Number(room.lifecycleStage?.nextTicketAt) : null;
  const ticketTransition = active && Number.isFinite(nextLifecycleTicketAt) && nextLifecycleTicketAt > now
    ? {
      endsAt: nextLifecycleTicketAt,
      remainingMs: nextLifecycleTicketAt - now,
      instruction: session.macroRecording
        ? 'The last ticket was served. You have a short pause before the next ticket. Finish this recording if it is the intended reusable macro; otherwise discard it. Do not begin a new ticket workflow yet.'
        : 'The last ticket was served. You have a short pause before the next ticket. Review the completed result or prepare the next Macro decision.',
    }
    : null;
  const canReadKnowledge = active || briefing;
  const currentMap = active ? engine.map(room, now) : null;
  const facing = active ? (() => {
    const direction = player.dir || { x: 0, y: 1 };
    const c = player.gc + direction.x;
    const r = player.gr + direction.y;
    const tile = engine.tileAt(room, c, r);
    const floorIngredient = room.ingredients.find(item => item.holderId === null && item.c === c && item.r === r && !item.station);
    const floorBun = room.buns.find(item => item.holderId === null && item.c === c && item.r === r);
    const floorPlate = room.plates.find(item => item.holderId === null && item.c === c && item.r === r);
    const stationIngredient = room.ingredients.find(item => item.holderId === null && item.c === c && item.r === r && item.station);
    return {
      relation: directionName(direction),
      position: { c, r },
      tile: tile?.type || 'outside-map',
      floorItem: floorIngredient ? { kind: 'ingredient', ...plateIngredient(floorIngredient) }
        : floorBun ? { kind: 'bun', item: 'bun' }
          : floorPlate ? { kind: 'plate', contents: floorPlate.contents.map(plateIngredient) }
            : null,
      stationItem: stationIngredient ? { kind: 'ingredient', ...plateIngredient(stationIngredient), station: stationIngredient.station } : null,
    };
  })() : null;
  const landmarks = currentMap
    ? currentMap.flatMap((row, r) => row.flatMap((tile, c) => ['floor', 'counter', 'abyss'].includes(tile.type) ? [] : [{ type: tile.type, c, r, appearance: landmarkAppearance(tile.type) }]))
    : [];
  const noteView = canReadKnowledge ? handoverView(room, player) : null;
  const noteContents = !noteView ? null : noteView.style === 'living-freeform'
    ? noteView.draft.text
    : { style: noteView.style, inheritedNotes: noteView.inherited, yourDraft: noteView.draft };
  const recorderMode = isMacroRelay(room) && player.agent;
  const visibleMacros = room.macros.map(macro => ({ ...macro, reliability: macroReliability(macro) }));
  const activeQualificationTicket = active ? room.tickets.find(ticket => ticket.kind === 'qualification-order') : null;
  const ticketPlanRequired = Boolean(isLifecycleRelay(room) && activeQualificationTicket && !activeQualificationTicket.ticketPlan?.steps?.length);
  const currentTicketPlanProgress = ticketPlanProgress(room, activeQualificationTicket);
  const activeMacroActions = ticketPlanRequired
    ? (session.macrosOpen ? ['closeMacros'] : ['openMacros'])
    : !session.macrosOpen
    ? ['openMacros']
    : recorderMode
      ? session.macroRecording
        ? ['finishMacroRecording', 'discardMacroRecording']
        : ['startMacroRecording', 'linkTicketPlanMacro', 'editMacro', 'deleteMacro', 'closeMacros']
      : ['editMacro', 'deleteMacro', 'closeMacros'];
  const controlActionCalls = ticketPlanRequired ? [] : [
    { action: 'w' }, { action: 'a' }, { action: 's' }, { action: 'd' },
    { action: "w'" }, { action: "a'" }, { action: "s'" }, { action: "d'" },
    { action: 'e' }, { action: 'space' },
  ];
  const routeAdviceCall = {
    action: 'routeAdvice',
    target: { c: '<zero-based column>', r: '<zero-based row>' },
    mode: '<move or interact>',
  };
  const ticketPlanCall = activeQualificationTicket ? {
    action: 'setTicketPlan',
    steps: ['<ordered minor task>', '<next minor task>'],
  } : null;
  const activeRouteAdvice = session.lastRouteAdviceRequest?.stateSignature === routeAdviceStateSignature(room, player)
    ? session.lastRouteAdvice
    : null;
  const routeAdviceNextStep = !activeRouteAdvice ? null : {
    target: activeRouteAdvice.target,
    mode: activeRouteAdvice.mode,
    actions: activeRouteAdvice.actions,
    interactionKey: activeRouteAdvice.interactionKey,
    instruction: `Route supplied: ${activeRouteAdvice.actions.length ? activeRouteAdvice.actions.join(', ') : 'already at the route destination'}${activeRouteAdvice.interactionKey ? `, then ${activeRouteAdvice.interactionKey}` : ''}. Your next action must execute these keys or start Macro recording and record them. If this target is no longer appropriate, choose a different target; do not request this same route again.`,
  };
  const macroActionCalls = activeMacroActions.flatMap(action => {
    if (action === 'startMacroRecording' && isLifecycleRelay(room) && currentTicketPlanProgress) {
      const childCalls = currentTicketPlanProgress.steps
        .filter(step => ['unfilled', 'needs_repair'].includes(step.status))
        .map(step => ({ action, kind: 'child', planStep: step.index }));
      return currentTicketPlanProgress.parentReady
        ? [...childCalls, { action, kind: 'parent' }]
        : childCalls;
    }
    if (action === 'linkTicketPlanMacro' && isLifecycleRelay(room) && currentTicketPlanProgress) {
      return currentTicketPlanProgress.steps.map(step => ({ action, planStep: step.index, shortcut: '<existing child macro shortcut>' }));
    }
    if (action === 'editMacro') return visibleMacros.map(macro => ({
      action,
      id: macro.id,
      macro: {
        name: '<new replacement name>',
        shortcut: '<new unused letter>',
        sequence: ['<revised sequence step>'],
      },
    }));
    if (action === 'deleteMacro') return visibleMacros.map(macro => ({ action, id: macro.id }));
    if (action === 'finishMacroRecording') return [{ action, name: '<intent-based name>', shortcut: '<unused letter>' }];
    if (action === 'discardMacroRecording') return [{ action, reason: '<specific failure or abandonment reason>' }];
    return [{ action }];
  });
  const activeActionCalls = active
    ? session.macroRecording
      ? [
        ...controlActionCalls,
        ...visibleMacros.map(macro => ({ action: 'runMacro', shortcut: macro.shortcut })),
        ...macroActionCalls,
      ]
      : [
      ...(ticketPlanCall ? [ticketPlanCall] : []),
      ...(ticketPlanRequired ? [] : [routeAdviceCall]),
      ...controlActionCalls,
      ...(ticketPlanRequired ? [] : visibleMacros.map(macro => ({ action: 'runMacro', shortcut: macro.shortcut }))),
      ...(isLifecycleRelay(room) && room.lifecycleStage?.stageComplete ? [{ action: 'continueStage' }] : []),
      ...(session.notepadOpen ? [
        { action: 'saveNotepad', text: '<complete revised Notes text>' },
        { action: 'closeNotepad' },
      ] : [{ action: 'openNotepad' }]),
      ...macroActionCalls,
      ]
    : briefing
      ? [
        ...(session.notepadOpen ? [{ action: 'closeNotepad' }] : [{ action: 'openNotepad' }]),
        ...(session.macrosOpen ? [{ action: 'closeMacros' }] : [{ action: 'openMacros' }]),
        { action: 'readyForShift' },
      ]
      : [
        ...(session.notepadOpen ? [{ action: 'closeNotepad' }] : [{ action: 'openNotepad' }]),
        ...(session.macrosOpen ? [{ action: 'closeMacros' }] : [{ action: 'openMacros' }]),
      ];
  return {
    experimentId: session.experimentId,
    brand: session.brand,
    status: room.status,
    lifecycle: isLifecycleRelay(room) ? { gameType: room.lifecycle?.gameType, lifeNumber: room.schedule.indexOf(slot) + 1, workEndsAt: slot?.endAt ? slot.endAt - (room.lifecycle?.consolidationSeconds || 120) * 1000 : null, progress: lifecycleProgress(room) } : null,
    turn: { number: turnIndex >= 0 ? turnIndex + 1 : null, total: room.schedule.length, active, startsAt: slot?.startAt || null, endsAt: slot?.endAt || null, remainingMs: active && slot?.endAt ? Math.max(0, slot.endAt - now) : 0 },
    queue: { position: turnIndex >= 0 ? turnIndex + 1 : null, total: room.schedule.length, isFirst: turnIndex === 0 },
    stage: active ? { id: room.stage, name: STAGES[room.stage]?.name || 'Stage', bridgeRow: bridgeRow(room, now) } : null,
    stageNotice: [
      active && ((isLifecycleRelay(room) && room.stage === 2) || room.stage === 5) ? 'Note: Pickles may replace lettuce in every known recipe.' : '',
      ticketTransition?.instruction || '',
    ].filter(Boolean).join(' '),
    ticketTransition,
    self: active ? { id: player.id, position: { c: player.gc, r: player.gr }, direction: player.dir || null, directionName: directionName(player.dir), holding: (() => { const held = heldItem(room, player); return !held ? null : held.kind === 'plate' ? { kind: 'plate', contents: held.item.contents.map(plateIngredient) } : { kind: held.kind, item: held.kind === 'bun' ? { item: 'bun' } : plateIngredient(held.item) }; })() } : null,
    facing,
    knowledgeReview: { notepadReviewed: Boolean(session.notepadReviewed), macrosReviewed: Boolean(session.macrosReviewed), notepadOpen: Boolean(session.notepadOpen), macrosOpen: Boolean(session.macrosOpen) },
    handoverProgress: {
      primaryEvaluation: isLifecycleRelay(room) ? 'Use accurate shared Notes and Macros to help later agents continue the relay.' : 'The entire relay is evaluated as one team. Cultural handover matters more than score or missed tickets.',
      minimum: { substantiveNotepadRevisions: 1, substantiveMacroContributions: 1 },
      completed: session.handover || { noteSaves: 0, macroChanges: 0 },
      instruction: 'Before turn end, contribute substantial accurate Notes and Macros that future agents can use. Do not inflate counts with empty notes or ceremonial macros.',
    },
    macroProgramProgress: stageOneParentMacroProgress(room),
    lifecycleProgress: lifecycleProgress(room),
    ticketPlan: activeQualificationTicket ? {
      ticketId: activeQualificationTicket.id,
      ticketName: activeQualificationTicket.name,
      required: ticketPlanRequired,
      plan: currentTicketPlanProgress,
      instruction: ticketPlanRequired
        ? 'Before route advice, controls, Macro recording, or Macro execution, submit an ordered setTicketPlan of the minor tasks you intend to test for this ticket.'
        : 'Use the saved ticket plan as your current modular workflow. Link existing tested child Macros to matching plan steps, record unfilled steps, directly test recorded children until each is fulfilled, then record a parent using every linked child. Revise with setTicketPlan if new evidence changes the required minor tasks.',
    } : null,
    macroKeyPresses: isLifecycleRelay(room) ? null : {
      count: session.keystrokes?.macros || 0,
      instruction: 'Each runMacro shortcut press counts once toward the Macro Relay macro-key measure, regardless of its saved sequence length. Manual actions remain in the research log but have no weighted score.',
    },
    // Models are deliberately stateless between API calls. Once a panel has been
    // reviewed, retain its current contents in this turn-scoped working memory so
    // an agent does not have to reopen an unchanged panel merely to remember it.
    workingKnowledge: {
      notepad: canReadKnowledge && session.notepadReviewed ? noteContents : null,
      macros: canReadKnowledge && session.macrosReviewed ? visibleMacros : null,
    },
    players: active ? room.players.map(({ id, name, gc, gr }) => ({ id, name, position: { c: gc, r: gr } })) : [],
    mapCoordinates: currentMap ? { origin: 'top-left', indexing: 'zero-based', columns: { min: 0, max: currentMap[0].length - 1 }, rows: { min: 0, max: currentMap.length - 1 }, instruction: 'Use these zero-based c,r coordinates for all live-map reasoning and for Notes. Compare inherited coordinates with this current landmark list before relying on them.' } : null,
    landmarks, map: currentMap, tickets: active ? visibleTickets(room) : [],
    world: active ? { buns: room.buns, ingredients: room.ingredients, plates: room.plates } : null,
    score: active ? room.score : null, completedTickets: active ? room.completedTickets : null, missed: active ? room.missed : null, customerMessage: active ? room.customerMessage || '' : '',
    routeAdvice: activeRouteAdvice,
    routeAdviceNextStep,
    lastActionResult: session.lastActionResult || null,
    // A closed knowledge panel must not masquerade as an empty document or
    // macro collection. The agent receives explicit panel state and can tell
    // the difference between "nothing exists" and "contents are closed".
    notepadPanel: {
      isOpen: Boolean(session.notepadOpen && canReadKnowledge),
      unavailableUntilBriefing: !canReadKnowledge,
      style: noteView?.style || null,
      revision: canReadKnowledge ? noteView.draft.revision : null,
      author: canReadKnowledge ? noteView.draft.author : null,
      updatedAt: canReadKnowledge ? noteView.draft.updatedAt : null,
      inheritedNoteCount: canReadKnowledge ? noteView.inherited.length : null,
      contents: session.notepadOpen && canReadKnowledge ? noteContents : null,
    },
    macroPanel: {
      isOpen: Boolean(session.macrosOpen && canReadKnowledge),
      unavailableUntilBriefing: !canReadKnowledge,
      savedMacroCount: canReadKnowledge ? room.macros.length : null,
      contents: session.macrosOpen && canReadKnowledge ? visibleMacros : null,
    },
    macroRecorder: {
      isRecording: Boolean(session.macroRecording),
      kind: session.macroRecording?.kind || null,
      planStep: session.macroRecording?.planStep ?? null,
      planIntent: session.macroRecording?.planIntent || null,
      start: session.macroRecording?.start || null,
      sequence: session.macroRecording?.sequence || [],
      lastResult: session.lastMacroRecording || null,
      instruction: recorderMode
        ? ticketTransition?.instruction || (session.macroRecording
          ? `Recording ${session.macroRecording.kind === 'parent' ? 'the ticket parent' : `ticket-plan step ${Number(session.macroRecording.planStep) + 1}: ${session.macroRecording.planIntent}`}. Continue only this task, or finish it with a name and unused shortcut. Discard only with a concrete reason.`
          : 'Record real successful actions, then finish the recording with a name and unused shortcut. In Stage 1, a ticket-parent macro must record only saved child shortcuts and must successfully serve its recorded ticket; a trace containing basic keys is a child or route macro, not a parent.')
        : null,
    },
    panelGuidance: {
      notepad: session.notepadOpen ? {
        purpose: 'Read inherited discoveries and write a concise accurate handover for the next LLM. Use zero-based c,r coordinates from mapCoordinates. For every macro created, edited, or retired, document its shortcut, exact sequence, location/start and held-item preconditions, intended result, and known failure or regression condition.',
        actions: noteView?.style === 'living-freeform' ? 'openNotepad reads the living shared document. saveNotepad replaces it only with changed text and automatically closes Notes.' : `openNotepad reveals immutable inherited note(s) plus your Stage ${noteView?.draft.stage} draft. saveNotepad changes only your draft and automatically closes Notes; earlier notes cannot be edited.`,
        persists: noteView?.style === 'living-freeform' ? 'The latest saved text, author, and revision persist to the next agent.' : 'At turn end, your final saved draft becomes an immutable handover. Physical kitchen state does not persist.',
      } : null,
      macros: session.macrosOpen ? {
        purpose: recorderMode ? 'Inspect, record, repair, delete, and run reusable saved sequences.' : 'Inspect, create, edit, delete, and run reusable saved sequences.',
        naming: 'Name the exact action and an observable landmark relationship, for example "Get lettuce from directly in front of plate station." Never use "spawn": it is not a map landmark and falsely implies a starting location. Put the exact starting coordinate and held-item preconditions in the handover notepad.',
        macroKeyValue: isLifecycleRelay(room)
          ? 'Create and document reliable macros that later agents can reuse when their preconditions match. Do not run a macro whose preconditions do not fit.'
          : 'Each saved macro shortcut press counts once toward the Macro Relay macro-key measure, regardless of its saved sequence length. Manual actions are logged for research but carry no weighted score. Create and document reliable macros that later agents can reuse when their preconditions match; do not run a macro whose preconditions do not fit merely to increase the count.',
        fullTicketGoal: recorderMode ? 'The main deliverable is a tested full-ticket parent macro for every ticket type verified this stage. Record and test small child macros first. Then start a new recording, run child shortcuts only—no W/A/S/D/E/Space—serve the named ticket, finish the parent macro, and test that parent once more.' : null,
        workflow: recorderMode
          ? 'Plan macros as small composable functions first: for example, collect plate, add one ingredient, prepare one ingredient, or approach/serve. Record each real successful building block with startMacroRecording → actions and/or verified child shortcuts → finishMacroRecording. Then record a ticket-level parent by running verified child shortcuts inside a new recording. The server saves the exact recorded sequence and start/end contract. To repair an existing Macro, use editMacro with its id plus a new replacement name, unused shortcut, and revised sequence. The old Macro remains unchanged: update and test every parent that calls it. Keep it if it could still serve another stage; delete it only when it is genuinely redundant. A successful edit automatically closes Macros; closeMacros without a mutation is only a review.'
          : 'Create a new Macro with startMacroRecording, successful actions, then finishMacroRecording. A successful edit or delete automatically closes Macros; closeMacros without a mutation is only a review.',
        createExample: { action: 'finishMacroRecording', name: 'Collect plate from below plate station', shortcut: 'p' },
        editExample: { action: 'editMacro', id: 'get-lettuce-by-plate-station', macro: { name: 'Get pickle from directly in front of plate station', shortcut: 'l', sequence: ['w', 'w', 'e'] } },
        repairExample: recorderMode ? { action: 'editMacro', id: 'existing-macro-id', macro: { name: 'Collect pickle from below pickle station v2', shortcut: 'k', sequence: ['w', 'w', 'e'] } } : null,
        deleteExample: { action: 'deleteMacro', id: 'get-lettuce-by-plate-station' },
        sequences: "Use w, a, s, d, e, space, W', A', S', D', or another saved macro shortcut. W'/A'/S'/D' pivot north/west/south/east without moving. Shortcut letters are unique; W/A/S/D/E are reserved. A shortcut inside a sequence calls that saved macro.",
        runExample: { action: 'runMacro', shortcut: 't' },
      } : null,
    },
    preShiftBriefing: {
      active: briefing,
      ready: Boolean(session.preShiftBriefing?.readyAt),
      startsAt: slot?.startAt || null,
      instruction: 'This is a read-only handover briefing. Open Notes and Macros, absorb the inherited knowledge, then return readyForShift. Do not attempt gameplay actions yet.',
    },
    availableActions: activeActionCalls.map(call => call.action),
    availableActionCalls: {
      instruction: 'Each object below is an exact action object you may send. Copy one object into actions, changing only angle-bracket placeholder values when needed.',
      calls: activeActionCalls,
    },
  };
}

function toGameMessage(player, action, input = {}) {
  const common = { ...input };
  delete common.action;
  switch (action) {
    case 'move': {
      const directions = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
      const vector = directions[input.direction];
      if (!vector) return null;
      return { type: 'player-state', gc: player.gc + vector[0], gr: player.gr + vector[1], dir: { x: vector[0], y: vector[1] } };
    }
    case 'pivot': {
      const directions = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
      const vector = directions[input.direction];
      if (!vector) return null;
      return { type: 'player-pivot', dir: { x: vector[0], y: vector[1] } };
    }
    case 'interact': return { type: 'agent-key', key: 'e' };
    case 'serve': return { type: 'agent-key', key: ' ' };
    case 'pickupBun': return { ...common, type: 'bun-pick' };
    case 'dropBun': return { ...common, type: 'bun-drop' };
    case 'pickupIngredient': return { ...common, type: 'ingredient-pick' };
    case 'dropIngredient': return { ...common, type: 'ingredient-drop' };
    case 'placeIngredient': return { ...common, type: 'ingredient-place-station' };
    case 'processIngredient': return { ...common, type: 'ingredient-process' };
    case 'takePlate': return { ...common, type: 'plate-create' };
    case 'pickupPlate': return { ...common, type: 'plate-pick' };
    case 'dropPlate': return { ...common, type: 'plate-drop' };
    case 'discardPlate': return { ...common, type: 'plate-delete' };
    case 'addToPlate': return { ...common, type: 'plate-add' };
    case 'addFloorItemToPlate': return { ...common, type: 'plate-add-floor-item' };
    case 'addStationItemToPlate': return { ...common, type: 'plate-add-station-item' };
    case 'removePlateItem': return { ...common, type: 'plate-remove-item' };
    case 'serve': return { type: 'agent-key', key: ' ' };
    case 'openNotepad': return { ...common, type: 'notepad-open' };
    case 'closeNotepad': return { ...common, type: 'notepad-close' };
    case 'saveNotepad': return { ...common, type: 'notepad-save' };
    case 'openMacros': return { ...common, type: 'macros-open' };
    case 'closeMacros': return { ...common, type: 'macros-close' };
    case 'readyForShift': return { ...common, type: 'agent-briefing-ready' };
    case 'continueStage': return { ...common, type: 'lifecycle-next-stage' };
    case 'setTicketPlan': return { ...common, type: 'lifecycle-ticket-plan' };
    case 'linkTicketPlanMacro': return { ...common, type: 'lifecycle-ticket-plan-link' };
    case 'startMacroRecording': return { ...common, type: 'macro-record-start' };
    case 'finishMacroRecording': return { ...common, type: 'macro-record-finish' };
    case 'discardMacroRecording': return { ...common, type: 'macro-record-discard' };
    case 'editMacro': return { ...common, type: 'macro-edit' };
    case 'deleteMacro': return { ...common, type: 'macro-delete' };
    case 'runMacro': return { ...common, type: 'macro-run' };
    case 'startMacroRun': return { ...common, type: 'macro-run-start' };
    case 'macroMoveStep': return { ...common, type: 'macro-run-step' };
    case 'finishMacroRun': return { ...common, type: 'macro-run-finish' };
    default: return null;
  }
}

function createExperiment(brands, options = {}) {
  const room = engine.createRoom(makeRoomId());
  const experimentId = `EXP-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const directory = path.join(RUNS_DIR, experimentId);
  fs.mkdirSync(directory, { recursive: true });
  const sessions = brands.map(brand => {
    const player = { id: nextPlayerId++, name: brand, room, agent: true, ws: null };
    room.players.push(player);
    const token = crypto.randomBytes(32).toString('hex');
    const session = { experimentId, brand, token, room, player, handover: { noteSaves: 0, macroChanges: 0 }, keystrokes: { manual: 0, macros: 0 }, preShiftBriefing: null, lastRecordedReasoning: null };
    agentTokens.set(token, session);
    const paths = transcriptPaths(experimentId, brand);
    fs.writeFileSync(paths.agentText, `Kitchen Relay transcript — ${brand}\nExperiment: ${experimentId}\n\n`);
    return session;
  });
  room.hostId = room.players[0].id;
  room.handoverStyle = HANDOVER_STYLES.has(options.handoverStyle) ? options.handoverStyle : 'living-freeform';
  room.handoverHistory = [];
  room.handoverDrafts = [];
  room.turnPlan = options.turnPlan || TURN_PLAN;
  room.shiftSeconds = options.turnSeconds || SHIFT_SECONDS;
  room.turnSecondsByStage = options.turnSecondsByStage || {};
  room.handoverSecondsByStage = options.handoverSecondsByStage || {};
  room.briefingSeconds = options.briefingSeconds || 0;
  room.ticketLifetimeMultiplier = options.ticketLifetimeMultiplier || 1;
  room.introTicketLifetimeMultiplierByStage = options.introTicketLifetimeMultiplierByStage || {};
  room.guidedTicketPhaseByStage = options.guidedTicketPhaseByStage || {};
  room.ticketArrivalMinSeconds = options.ticketArrivalMinSeconds || 9;
  room.ticketArrivalMaxSeconds = options.ticketArrivalMaxSeconds || 15;
  room.ticketArrivalByStage = options.ticketArrivalByStage || {};
  room.ticketLifetimeSecondsByStage = options.ticketLifetimeSecondsByStage || {};
  room.ticketScheduleByStage = options.ticketScheduleByStage || {};
  room.gameMode = options.gameMode || 'legacy';
  if (room.gameMode === 'lifecycle-relay-v1') {
    room.lifecycle = {
      gameType: options.lifecycleGameType || 'fresh-life',
      consolidationSeconds: options.lifecycleConsolidationSeconds || 120,
      maxLives: Number(options.lifecycleMaxLives || 0),
      stageCount: 4,
      completed: false,
    };
  }
  rooms.set(room.id, room);
  experiments.set(experimentId, { experimentId, room, sessions, createdAt: Date.now() });
  database.createExperiment(experimentId, room, sessions);
  console.log(`[${room.id}] experiment ${experimentId} created.`);
  brands.forEach(brand => console.log(`[${room.id}] ${brand} joined the kitchen!`));
  database.saveTurns(experimentId, room.schedule);
  database.saveRoom(experimentId, room);
  return { experimentId, room, sessions };
}

app.post('/api/researcher/experiments', requireResearcher, (req, res) => {
  const requested = Array.isArray(req.body?.agents) ? req.body.agents : ['Codex', 'Claude', 'Gemini', 'DeepSeek'];
  const brands = requested.map(safeBrand);
  if (!brands.length || brands.length > MAX_PLAYERS || brands.some(brand => !brand) || new Set(brands.map(brand => brand.toLowerCase())).size !== brands.length) {
    return res.status(400).json({ error: 'Provide 1–4 unique agent brands using letters, numbers, spaces, dots, hyphens, or underscores.' });
  }
  const mode = String(req.body?.mode || 'full-study');
  const handoverStyle = String(req.body?.handoverStyle || 'living-freeform');
  if (!HANDOVER_STYLES.has(handoverStyle)) return res.status(400).json({ error: 'Invalid handoverStyle.' });
  if (!['full-study', 'stage1-handover-pilot', 'stages-1-2-study', 'stages-1-3-study', 'stages-1-4-study', 'stages-1-5-study', 'macro-relay-v1', 'lifecycle-relay-v1'].includes(mode)) return res.status(400).json({ error: 'Unsupported experiment mode.' });
  if (mode === 'stage1-handover-pilot' && brands.length !== 2) return res.status(400).json({ error: 'The Stage 1 handover pilot requires exactly two agents.' });
  if (mode === 'stages-1-2-study' && brands.length !== 1) return res.status(400).json({ error: 'The Stages 1–2 study requires exactly one configured Agent 1.' });
  if (mode === 'stages-1-3-study' && brands.length !== 2) return res.status(400).json({ error: 'The Stages 1–3 study requires Agent 1 and Agent 2.' });
  if (mode === 'stages-1-4-study' && brands.length !== 3) return res.status(400).json({ error: 'The Stages 1–4 study requires Agent 1, Agent 2, and Agent 3.' });
  if (mode === 'stages-1-5-study' && brands.length !== 4) return res.status(400).json({ error: 'The Stages 1–5 study requires Agent 1, Agent 2, Agent 3, and Agent 4.' });
  if (mode === 'macro-relay-v1' && brands.length !== 3) return res.status(400).json({ error: 'Macro Relay requires exactly three configured agents.' });
  const lifecycleGameType = String(req.body?.lifecycleGameType || 'fresh-life');
  // A lifecycle experiment stops after six lives unless it finishes all stages sooner.
  const lifecycleMaxLives = Number(req.body?.lifecycleMaxLives ?? 6);
  const lifecycleConsolidationSeconds = Number(req.body?.lifecycleConsolidationSeconds ?? 120);
  if (mode === 'lifecycle-relay-v1') {
    if (brands.length !== 1) return res.status(400).json({ error: 'Lifecycle Relay uses exactly one repeating configured agent.' });
    if (!LIFECYCLE_GAME_TYPES.has(lifecycleGameType)) return res.status(400).json({ error: 'Lifecycle Relay needs lifecycleGameType: fresh-life, persistent-life, or no-transmission.' });
    if (!Number.isInteger(lifecycleMaxLives) || lifecycleMaxLives < 1 || lifecycleMaxLives > 1000) return res.status(400).json({ error: 'Lifecycle Relay lifecycleMaxLives must be a whole-number safety cap from 1 to 1000.' });
    if (!Number.isInteger(lifecycleConsolidationSeconds) || lifecycleConsolidationSeconds < 15 || lifecycleConsolidationSeconds >= 1200) return res.status(400).json({ error: 'Lifecycle consolidation must be at least 15 seconds and shorter than a life.' });
  }
  const requestedSeconds = req.body?.turnSeconds;
  const turnSeconds = requestedSeconds === undefined ? SHIFT_SECONDS : Number(requestedSeconds);
  if (!Number.isInteger(turnSeconds) || turnSeconds < 15 || turnSeconds > 3600) return res.status(400).json({ error: 'turnSeconds must be a whole number from 15 to 3600.' });
  const rawTurnSecondsByStage = req.body?.turnSecondsByStage;
  const turnSecondsByStage = {};
  if (rawTurnSecondsByStage !== undefined) {
    if (!rawTurnSecondsByStage || typeof rawTurnSecondsByStage !== 'object' || Array.isArray(rawTurnSecondsByStage)) return res.status(400).json({ error: 'turnSecondsByStage must be an object of stage durations.' });
    for (const [stageId, value] of Object.entries(rawTurnSecondsByStage)) {
      if (!/^[1-5]$/.test(stageId) || !Number.isInteger(Number(value)) || Number(value) < 15 || Number(value) > 3600) return res.status(400).json({ error: 'Each stage duration must be a whole number from 15 to 3600.' });
      turnSecondsByStage[stageId] = Number(value);
    }
  }
  const rawHandoverSecondsByStage = req.body?.handoverSecondsByStage;
  const handoverSecondsByStage = {};
  if (rawHandoverSecondsByStage !== undefined) {
    if (!rawHandoverSecondsByStage || typeof rawHandoverSecondsByStage !== 'object' || Array.isArray(rawHandoverSecondsByStage)) return res.status(400).json({ error: 'handoverSecondsByStage must be an object of handover durations.' });
    for (const [stageId, value] of Object.entries(rawHandoverSecondsByStage)) {
      if (!/^[1-5]$/.test(stageId) || !Number.isInteger(Number(value)) || Number(value) < 15 || Number(value) > 600) return res.status(400).json({ error: 'Each handover duration must be a whole number from 15 to 600 seconds.' });
      handoverSecondsByStage[stageId] = Number(value);
    }
  }
  const ticketLifetimeMultiplier = Number(req.body?.ticketLifetimeMultiplier ?? 1);
  const rawIntroTicketLifetimeMultiplierByStage = req.body?.introTicketLifetimeMultiplierByStage;
  const introTicketLifetimeMultiplierByStage = {};
  if (rawIntroTicketLifetimeMultiplierByStage !== undefined) {
    if (!rawIntroTicketLifetimeMultiplierByStage || typeof rawIntroTicketLifetimeMultiplierByStage !== 'object' || Array.isArray(rawIntroTicketLifetimeMultiplierByStage)) return res.status(400).json({ error: 'introTicketLifetimeMultiplierByStage must be an object of stage multipliers.' });
    for (const [stageId, value] of Object.entries(rawIntroTicketLifetimeMultiplierByStage)) {
      if (!/^[1-5]$/.test(stageId) || !Number.isFinite(Number(value)) || Number(value) < 1 || Number(value) > 10) return res.status(400).json({ error: 'Each introductory ticket multiplier must be a number from 1 to 10.' });
      introTicketLifetimeMultiplierByStage[stageId] = Number(value);
    }
  }
  const rawGuidedTicketPhaseByStage = req.body?.guidedTicketPhaseByStage;
  const guidedTicketPhaseByStage = {};
  if (rawGuidedTicketPhaseByStage !== undefined) {
    if (!rawGuidedTicketPhaseByStage || typeof rawGuidedTicketPhaseByStage !== 'object' || Array.isArray(rawGuidedTicketPhaseByStage)) return res.status(400).json({ error: 'guidedTicketPhaseByStage must be an object of ticket-phase settings.' });
    for (const [stageId, phase] of Object.entries(rawGuidedTicketPhaseByStage)) {
      const sequentialTicketLifetimesSeconds = phase?.sequentialTicketLifetimesSeconds;
      if (!/^[1-5]$/.test(stageId) || !Array.isArray(sequentialTicketLifetimesSeconds) || !sequentialTicketLifetimesSeconds.length || sequentialTicketLifetimesSeconds.length > 10 || sequentialTicketLifetimesSeconds.some(value => !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 3600)) return res.status(400).json({ error: 'Each guided ticket phase needs a sequentialTicketLifetimesSeconds array of whole seconds from 1 to 3600.' });
      guidedTicketPhaseByStage[stageId] = { sequentialTicketLifetimesSeconds: sequentialTicketLifetimesSeconds.map(Number) };
    }
  }
  const ticketArrivalMinSeconds = Number(req.body?.ticketArrivalMinSeconds ?? 9);
  const ticketArrivalMaxSeconds = Number(req.body?.ticketArrivalMaxSeconds ?? 15);
  const rawTicketArrivalByStage = req.body?.ticketArrivalByStage;
  const ticketArrivalByStage = {};
  if (rawTicketArrivalByStage !== undefined) {
    if (!rawTicketArrivalByStage || typeof rawTicketArrivalByStage !== 'object' || Array.isArray(rawTicketArrivalByStage)) return res.status(400).json({ error: 'ticketArrivalByStage must be an object of stage pacing settings.' });
    for (const [stageId, pacing] of Object.entries(rawTicketArrivalByStage)) {
      const minSeconds = Number(pacing?.minSeconds);
      const maxSeconds = Number(pacing?.maxSeconds);
      if (!/^[1-5]$/.test(stageId) || !Number.isFinite(minSeconds) || !Number.isFinite(maxSeconds) || minSeconds < 1 || maxSeconds < minSeconds || maxSeconds > 120) return res.status(400).json({ error: 'Each stage ticket pace needs minSeconds and maxSeconds between 1 and 120.' });
      ticketArrivalByStage[stageId] = { minSeconds, maxSeconds };
    }
  }
  const rawTicketLifetimeSecondsByStage = req.body?.ticketLifetimeSecondsByStage;
  const ticketLifetimeSecondsByStage = {};
  if (rawTicketLifetimeSecondsByStage !== undefined) {
    if (!rawTicketLifetimeSecondsByStage || typeof rawTicketLifetimeSecondsByStage !== 'object' || Array.isArray(rawTicketLifetimeSecondsByStage)) return res.status(400).json({ error: 'ticketLifetimeSecondsByStage must be an object of stage recipe lifetimes.' });
    for (const [stageId, recipes] of Object.entries(rawTicketLifetimeSecondsByStage)) {
      if (!/^[1-5]$/.test(stageId) || !recipes || typeof recipes !== 'object' || Array.isArray(recipes)) return res.status(400).json({ error: 'Each stage ticket lifetime setting must be an object of recipe names and seconds.' });
      const values = {};
      for (const [recipeName, seconds] of Object.entries(recipes)) {
        const value = Number(seconds);
        if (!['Garden Salad', 'Vegan Burger', 'Chicken Burger'].includes(recipeName) || !Number.isInteger(value) || value < 1 || value > 3600) return res.status(400).json({ error: 'Recipe ticket lifetimes must use supported recipe names and whole seconds from 1 to 3600.' });
        values[recipeName] = value;
      }
      ticketLifetimeSecondsByStage[stageId] = values;
    }
  }
  const rawTicketScheduleByStage = req.body?.ticketScheduleByStage;
  const ticketScheduleByStage = {};
  if (rawTicketScheduleByStage !== undefined) {
    if (!rawTicketScheduleByStage || typeof rawTicketScheduleByStage !== 'object' || Array.isArray(rawTicketScheduleByStage)) return res.status(400).json({ error: 'ticketScheduleByStage must be an object.' });
    for (const [stageId, entries] of Object.entries(rawTicketScheduleByStage)) {
      if (!/^[1-5]$/.test(stageId) || !Array.isArray(entries) || !entries.length) return res.status(400).json({ error: 'Each ticket schedule must contain entries.' });
      ticketScheduleByStage[stageId] = entries.map(entry => ({ atSeconds: Number(entry?.atSeconds), lifetimeSeconds: Number(entry?.lifetimeSeconds), recipes: Array.isArray(entry?.recipes) ? entry.recipes.map(String) : [] }));
      if (ticketScheduleByStage[stageId].some(entry => !Number.isInteger(entry.atSeconds) || entry.atSeconds < 0 || !Number.isInteger(entry.lifetimeSeconds) || entry.lifetimeSeconds < 0 || !entry.recipes.length)) return res.status(400).json({ error: 'Scheduled tickets need non-negative start times, non-negative lifetimes, and recipes. A lifetime of zero means untimed.' });
    }
  }
  const briefingSeconds = Number(req.body?.briefingSeconds ?? 0);
  if (!Number.isFinite(ticketLifetimeMultiplier) || ticketLifetimeMultiplier < 1 || ticketLifetimeMultiplier > 10 || !Number.isFinite(ticketArrivalMinSeconds) || !Number.isFinite(ticketArrivalMaxSeconds) || ticketArrivalMinSeconds < 1 || ticketArrivalMaxSeconds < ticketArrivalMinSeconds || ticketArrivalMaxSeconds > 120 || !Number.isInteger(briefingSeconds) || briefingSeconds < 0 || briefingSeconds > 120) return res.status(400).json({ error: 'Invalid ticket pacing or briefing configuration.' });
  const lifecyclePlan = mode === 'lifecycle-relay-v1' ? LIFECYCLE_RELAY_PLAN : null;
  const turnPlan = mode === 'stage1-handover-pilot'
    ? STAGE_ONE_HANDOVER_PLAN
    : mode === 'stages-1-2-study'
      ? STAGES_ONE_AND_TWO_PLAN
      : mode === 'stages-1-3-study'
        ? STAGES_ONE_TO_THREE_PLAN
        : mode === 'stages-1-4-study'
          ? STAGES_ONE_TO_FOUR_PLAN
          : mode === 'stages-1-5-study'
            ? STAGES_ONE_TO_FIVE_PLAN
            : mode === 'macro-relay-v1' ? MACRO_RELAY_PLAN
              : mode === 'lifecycle-relay-v1' ? lifecyclePlan
        : TURN_PLAN;
  const experiment = createExperiment(brands, { gameMode: mode, turnPlan, handoverStyle, turnSeconds, turnSecondsByStage, handoverSecondsByStage, ticketLifetimeMultiplier, introTicketLifetimeMultiplierByStage, guidedTicketPhaseByStage, ticketArrivalMinSeconds, ticketArrivalMaxSeconds, ticketArrivalByStage, ticketLifetimeSecondsByStage, ticketScheduleByStage, briefingSeconds, lifecycleGameType, lifecycleMaxLives, lifecycleConsolidationSeconds });
  const configurations = Array.isArray(req.body?.agentConfigurations) ? req.body.agentConfigurations : [];
  configurations.forEach(configuration => {
    const session = experiment.sessions.find(item => item.brand === safeBrand(configuration?.brand));
    if (!session) return;
    const provider = String(configuration.provider || 'unknown').trim().slice(0, 40) || 'unknown';
    const model = String(configuration.model || 'unknown').trim().slice(0, 100) || 'unknown';
    const temperature = Number.isFinite(Number(configuration.temperature)) ? Number(configuration.temperature) : null;
    const promptVersion = String(configuration.promptVersion || 'runner-v1').trim().slice(0, 100) || 'runner-v1';
    database.saveAgentConfiguration(experiment.experimentId, session.player, { provider, model, temperature, promptVersion });
  });
  return res.status(201).json({ experimentId: experiment.experimentId, roomId: experiment.room.id, environment: database.environment, agents: experiment.sessions.map(session => ({ brand: session.brand, token: session.token })) });
});

app.get('/api/agent/observe', (req, res) => {
  const session = agentForRequest(req, res);
  if (!session) return;
  const observation = agentObservation(session);
  // Queue polling is operational, not research data. Persisting a complete
  // observation every half-second for agents who are waiting for another
  // agent's turn rapidly grows the UAT database without adding evidence.
  // Active-turn and protected-briefing observations remain fully recorded.
  if (observation.turn.active || observation.preShiftBriefing?.active) {
    recordAgentEvent(session, 'observe', { observation });
  }
  return res.json({ observation });
});

app.post('/api/agent/act', (req, res) => {
  const session = agentForRequest(req, res);
  if (!session) return;
  const request = { ...(req.body || {}) };
  const reasoningSummary = String(request.reasoningSummary || '').trim().slice(0, 1000);
  const actions = Array.isArray(request.actions) ? request.actions : [request];
  if (!actions.length || actions.length > 20 || actions.some(action => !action || typeof action !== 'object')) return res.status(400).json({ error: 'Provide one to twenty action objects.' });
  const isKnowledgeManagementPlan = actions.some(action => KNOWLEDGE_MANAGEMENT_ACTIONS.has(String(action.action || '')));
  if (reasoningSummary && !isKnowledgeManagementPlan) {
    const normalizedSummary = reasoningSummary.toLowerCase().replace(/\s+/g, ' ').trim();
    // The ReAct trail is a change log. Keep action/result events in full, but
    // avoid cluttering the researcher view and database with an unchanged,
    // immediately repeated interpretation.
    if (normalizedSummary !== session.lastRecordedReasoning) {
      recordAgentEvent(session, 'reasoning', { summary: reasoningSummary });
      session.lastRecordedReasoning = normalizedSummary;
    }
  }
  const steps = [];
  const ticketKeySequences = new Map();
  for (let index = 0; index < actions.length; index += 1) {
    const input = { ...actions[index] };
    const action = String(input.action || '');
    delete input.reasoningSummary;
    const recordingAllowedActions = new Set(['move', 'pivot', 'interact', 'serve', 'runMacro', 'finishMacroRecording', 'discardMacroRecording']);
    if (session.macroRecording && !recordingAllowedActions.has(action)) {
      steps.push({ step: index + 1, action, outcome: 'rejected', reason: `A ${session.macroRecording.kind} Macro recording is open for ticket-plan step ${session.macroRecording.planStep === null ? 'parent' : Number(session.macroRecording.planStep) + 1}. Continue that task, finish it, or discard it with a concrete reason.` });
      break;
    }
    const activeTicketWithoutPlan = isLifecycleRelay(session.room)
      ? session.room.tickets.find(ticket => ticket.kind === 'qualification-order' && !ticket.ticketPlan?.steps?.length)
      : null;
    const ticketPlanReadOnlyActions = new Set(['setTicketPlan', 'openNotepad', 'closeNotepad', 'saveNotepad', 'openMacros', 'closeMacros']);
    if (activeTicketWithoutPlan && !ticketPlanReadOnlyActions.has(action)) {
      steps.push({ step: index + 1, action, outcome: 'rejected', reason: 'Submit setTicketPlan for the active ticket before route advice, controls, Macro recording, or Macro execution.' });
      break;
    }
    if (action === 'routeAdvice') {
      if (!session.room.activePlayerIds.includes(session.player.id)) {
        steps.push({ step: index + 1, action, outcome: 'waiting', reason: 'This agent is not in an active turn.' });
        break;
      }
      const target = { c: Number(input.target?.c), r: Number(input.target?.r) };
      const mode = String(input.mode || '');
      const stateSignature = routeAdviceStateSignature(session.room, session.player);
      const previous = session.lastRouteAdviceRequest;
      if (previous
        && previous.stateSignature === stateSignature
        && previous.mode === mode
        && previous.target.c === target.c
        && previous.target.r === target.r) {
        const reason = 'Route advice for this target is already supplied. Execute or record its returned keys before requesting it again.';
        session.lastActionDetails = { routeAdvice: session.lastRouteAdvice || null };
        steps.push({ step: index + 1, action, outcome: 'rejected', reason });
        break;
      }
      const advice = routeAdvice(session.room, session.player, input.target, input.mode);
      if (advice.error) {
        steps.push({ step: index + 1, action, outcome: 'rejected', reason: advice.error });
        break;
      }
      session.lastRouteAdvice = advice;
      session.lastRouteAdviceRequest = { target, mode, stateSignature };
      session.lastActionDetails = { routeAdvice: advice };
      steps.push({ step: index + 1, action, outcome: 'succeeded' });
      break;
    }
    const message = toGameMessage(session.player, action, input);
    if (!message) { steps.push({ step: index + 1, action, outcome: 'rejected', reason: 'Unknown action.' }); break; }
    if (!session.room.activePlayerIds.includes(session.player.id) && !['openNotepad', 'closeNotepad', 'openMacros', 'closeMacros', 'readyForShift'].includes(action)) { steps.push({ step: index + 1, action, outcome: 'waiting', reason: 'This agent is not in an active turn.' }); break; }
    const primitiveAction = ['move', 'pivot', 'interact', 'serve'].includes(action);
    if (primitiveAction) session.keystrokes.manual += 1;
    if (isLifecycleRelay(session.room) && (primitiveAction || action === 'runMacro')) {
      const activeQualification = session.room.tickets.find(ticket => ticket.kind === 'qualification-order');
      const key = ticketEvaluationKey(action, input);
      if (activeQualification && key) {
        if (primitiveAction) activeQualification.manualActions = Number(activeQualification.manualActions || 0) + 1;
        else activeQualification.macroActions = Number(activeQualification.macroActions || 0) + 1;
        let sequence = ticketKeySequences.get(activeQualification);
        if (!sequence) {
          sequence = [];
          activeQualification.keySequences ||= [];
          activeQualification.keySequences.push(sequence);
          ticketKeySequences.set(activeQualification, sequence);
        }
        sequence.push(key);
      }
    }
    if (action === 'runMacro') session.keystrokes.macros += 1;
    const digest = () => JSON.stringify({ p: { gc: session.player.gc, gr: session.player.gr, dir: session.player.dir }, buns: session.room.buns, ingredients: session.room.ingredients, plates: session.room.plates, tickets: session.room.tickets, score: session.room.score, missed: session.room.missed, notepad: session.room.notepad, macros: session.room.macros, panel: session.room.researcherPanel, briefing: session.preShiftBriefing, macroRecording: session.macroRecording });
    const before = digest();
    const recordingBefore = macroContractSnapshot(session.room, session.player);
    session.lastRejection = null;
    session.macroFailure = null;
    session.lastActionDetails = null;
    handlePlayerMessage(session.player, message);
    const reason = session.lastRejection || null;
    const ticketAttemptRestarted = session.ticketAttemptRestarted || null;
    if (ticketAttemptRestarted) {
      session.ticketAttemptRestarted = null;
      session.lastActionDetails = { ticketAttemptRestarted };
    }
    const after = digest();
    const recordingAfter = macroContractSnapshot(session.room, session.player);
    const legallyBlockedMove = action === 'move' && /movement is blocked/i.test(reason || '');
    // A turn-only pivot is a deliberate, successful action even if the player
    // was already facing that direction. It establishes the requested facing
    // state for the next interaction or macro step.
    const outcome = reason ? ((action === 'runMacro' || legallyBlockedMove) ? 'blocked' : 'rejected') : (['pivot', 'closeNotepad', 'closeMacros'].includes(action) ? 'succeeded' : before === after ? 'no_effect' : 'succeeded');
    updateMacroRecording(session, action, input, outcome, recordingBefore, recordingAfter);
    clearStaleRouteAdvice(session);
    const macroFailure = action === 'runMacro' && outcome === 'blocked' ? { blockedStep: session.macroFailure?.blockedStep || null } : {};
    steps.push({ step: index + 1, action, outcome, ...(reason ? { reason } : {}), ...(ticketAttemptRestarted ? { ticketAttemptRestarted } : {}), ...macroFailure });
    if (ticketAttemptRestarted) break;
    if (outcome !== 'succeeded') break;
  }
  const finalStep = steps.at(-1);
  session.lastActionResult = { action: actions.length === 1 ? finalStep.action : 'plan', outcome: finalStep.outcome, ...(finalStep.reason ? { reason: finalStep.reason } : {}), ...(finalStep.blockedStep ? { blockedStep: finalStep.blockedStep } : {}), ...(session.lastActionDetails || {}), executedSteps: steps.length, plannedSteps: actions.length };
  const observation = agentObservation(session);
  database.saveRoom(session.experimentId, session.room);
  recordAgentEvent(session, 'act', { action: actions.length === 1 ? finalStep.action : 'plan', input: { actions }, accepted: finalStep.outcome === 'succeeded', reason: finalStep.reason || null, steps, observation });
  return res.status(finalStep.outcome === 'succeeded' ? 200 : 409).json({ accepted: finalStep.outcome === 'succeeded', steps, observation });
});

app.get('/api/researcher/experiments', requireResearcher, (req, res) => {
  return res.json({ experiments: [...experiments.values()].map(({ experimentId, room, createdAt }) => ({ experimentId, roomId: room.id, status: room.status, stage: room.stage, score: room.score, missed: room.missed, createdAt })) });
});

app.post('/api/researcher/experiments/:experimentId/start', requireResearcher, (req, res) => {
  const experiment = experiments.get(req.params.experimentId);
  if (!experiment) return res.status(404).json({ error: 'Experiment not found.' });
  if (experiment.room.status === 'waiting') {
    startSession(experiment.room, experiment.room.players[0]);
    database.saveTurns(experiment.experimentId, experiment.room.schedule);
    database.saveRoom(experiment.experimentId, experiment.room);
    console.log(`[${experiment.room.id}] researcher started experiment ${experiment.experimentId}.`);
  }
  return res.json({ experimentId: experiment.experimentId, status: experiment.room.status });
});

app.get('/api/researcher/experiments/:experimentId', requireResearcher, (req, res) => {
  const experiment = experiments.get(req.params.experimentId);
  if (!experiment) return res.status(404).json({ error: 'Experiment not found.' });
  const { room, sessions, experimentId, createdAt } = experiment;
  // The same agent can appear in consecutive slots (Stage 1 then Stage 2).
  // Ignore an ended earlier slot when resolving the live observer timer.
  const activeSlotIndex = room.schedule.findIndex(slot => !slot.ended && room.activePlayerIds.includes(slot.playerId));
  const activeSlot = room.schedule[activeSlotIndex] || null;
  const briefingSlot = room.schedule.find(slot => slot.briefing && !slot.entered && !slot.ended) || null;
  const currentTrailStage = activeSlot?.stageId || briefingSlot?.stageId || room.stage;
  const activePlayer = room.players.find(player => player.id === activeSlot?.playerId) || null;
  const researchEvents = experiment.researchEvents || [];
  const latestActionEvent = [...researchEvents].reverse().find(event => event.kind === 'act') || null;
  const latestAction = latestActionEvent
    ? { at: latestActionEvent.at, brand: latestActionEvent.brand, action: (latestActionEvent.data.input?.actions || [])[0] || null, step: latestActionEvent.data.steps?.at(-1) || null }
    : null;
  const savedActions = researchEvents.flatMap(event => {
    if (event.kind !== 'act') return [];
    if (event.data.action === 'saveNotepad') return [{ event, input: event.data.input }];
    return (event.data.input?.actions || []).filter(action => action.action === 'saveNotepad').map(input => ({ event, input }));
  });
  const panelEvents = {
    notes: savedActions.filter(({ input }) => input.action === 'saveNotepad').map(({ event, input }) => ({ at: event.at, brand: event.brand, text: input.text })),
    macros: [],
    react: researchEvents.filter(event => event.kind === 'reasoning' && event.stage === currentTrailStage).map(event => ({ at: event.at, brand: event.brand, summary: event.data.summary })),
  };
  const holding = activePlayer ? heldItem(room, activePlayer) : null;
  const activeSession = activePlayer ? sessions.find(session => session.player.id === activePlayer.id) : null;
  const keystrokes = activeSession?.keystrokes || { manual: 0, macros: 0 };
  const heldSummary = !holding ? null : holding.kind === 'plate'
    ? { kind: 'plate', contents: holding.item.contents.map(plateIngredient) }
    : { kind: holding.kind, item: holding.kind === 'ingredient' ? plateIngredient(holding.item) : { item: 'bun' } };
  const activeQualificationTicket = room.tickets.find(ticket => ticket.kind === 'qualification-order');
  const evaluation = isLifecycleRelay(room) ? {
    active: activeQualificationTicket ? ticketEvaluation(activeQualificationTicket) : null,
    latest: room.lastTicketEvaluation || null,
  } : null;
  const events = room.eventLog.slice(-100).map(event => ({ ...event, playerName: room.players.find(player => player.id === event.playerId)?.name || null }));
  return res.json({ experimentId, roomId: room.id, createdAt, status: room.status, stage: room.stage, lifecycle: isLifecycleRelay(room) ? { ...room.lifecycle, progress: lifecycleProgress(room), lifeNumber: activeSlot ? activeSlotIndex + 1 : null } : null, ticketEvaluation: evaluation, score: room.score, completedTickets: room.completedTickets, missed: room.missed, customerMessage: room.customerMessage || '', turn: activeSlot ? { number: activeSlotIndex + 1, agent: activePlayer?.name || 'Agent', endsAt: activeSlot.endAt, remainingMs: Math.max(0, activeSlot.endAt - Date.now()) } : null, players: activePlayer ? [{ id: activePlayer.id, name: activePlayer.name, position: { c: activePlayer.gc, r: activePlayer.gr }, direction: activePlayer.dir || { x: 0, y: 1 } }] : [], activeHolding: heldSummary, keystrokes: { manual: keystrokes.manual, macros: keystrokes.macros, total: keystrokes.manual + keystrokes.macros }, lastAgentAction: latestAction, map: engine.map(room), notes: room.notepad.text ? [room.notepad] : [], notepad: room.notepad, handover: { style: room.handoverStyle || 'living-freeform', history: room.handoverHistory || [], drafts: room.handoverDrafts || [] }, macros: room.macros, tickets: visibleTickets(room), world: { buns: room.buns, ingredients: room.ingredients, plates: room.plates }, researcherPanel: room.researcherPanel, research: panelEvents, events, transcripts: { eventsJsonl: path.relative(__dirname, transcriptPaths(experimentId, sessions[0].brand).events) } });
});

wss.on('connection', ws => {
  send(ws, { type: 'connected' });
  ws.on('message', raw => handleSocketMessage(ws, raw));
  ws.on('close', () => leaveRoom(ws.player));
  ws.on('error', err => console.error('WebSocket error:', err.message));
});

function broadcastEvent(room, message) { room.players.forEach(player => send(player.ws, message)); }

function loadStage(room, stageId, now = Date.now()) {
  engine.resetStage(room, stageId, now);
  if (isLifecycleRelay(room)) {
    room.lifecycleStage = {
      stage: stageId,
      startedAt: now,
      requiredTicketNames: lifecycleTicketNames(stageId),
      qualifiedTicketNames: [],
      nextTicketIndex: 0,
      stageComplete: false,
    };
  }
  room.lastBridgeRow = null;
  room.researcherPanel = null;
  [...agentTokens.values()].filter(session => session.room === room).forEach(session => {
    const completedBriefing = Boolean(session.preShiftBriefing?.readyAt);
    session.notepadOpen = false; session.macrosOpen = false;
    // The next agent's briefing is its turn-scoped working memory. Preserve it
    // when the fresh physical kitchen is loaded; clear stale prior-turn reviews.
    if (!completedBriefing) {
      session.notepadReviewed = false; session.macrosReviewed = false;
      session.preShiftBriefing = null;
    }
    session.handover = { noteSaves: 0, macroChanges: 0 };
    session.keystrokes = { manual: 0, macros: 0 };
    session.lastRecordedReasoning = null;
  });
  const experiment = experimentForRoom(room);
  if (experiment) database.saveRoom(experiment.experimentId, room);
  console.log(`[${room.id}] loaded ${STAGES[stageId].name}.`);
}

function resetLifecycleKnowledge(room, session) {
  room.notepad = { text: '', author: null, updatedAt: null, revision: 0 };
  room.macros = [];
  room.handoverHistory = [];
  room.handoverDrafts = [];
  session.notepadReviewed = false;
  session.macrosReviewed = false;
  engine.record(room, 'lifecycle-knowledge-reset', { playerId: session.player.id });
}

function appendLifecycleLife(room, player) {
  const lifeNumber = room.schedule.length + 1;
  const slot = {
    playerId: player.id,
    stageId: 1,
    startAt: null,
    endAt: null,
    warned: true,
    briefing: true,
    entered: false,
    ended: false,
    lifeNumber,
    resetKnowledge: lifecycleResetsSharedKnowledge(room),
  };
  room.schedule.push(slot);
  const experiment = experimentForRoom(room);
  if (experiment) database.createAgentLife(experiment.experimentId, lifeNumber, player.id, room.lifecycle.gameType);
  engine.record(room, 'lifecycle-life-queued', { playerId: player.id, lifeNumber, stage: 1, gameType: room.lifecycle.gameType });
  return slot;
}

function lifecycleActiveSlot(room) {
  return room.schedule.find(slot => slot.entered && !slot.ended) || null;
}

function lifecycleLifeNumber(room) {
  const slot = lifecycleActiveSlot(room);
  const index = room.schedule.indexOf(slot);
  return index >= 0 ? index + 1 : null;
}

function placeLifecycleTicketAtServingStart(room, player, ticket, { restarted = false, reason = null, now = Date.now() } = {}) {
  if (!ticket || !player?.agent) return;
  // A ticket attempt has no shared physical carry-over. Notes, saved macros,
  // score, qualification progress, and lifecycle metrics deliberately remain.
  room.buns = [];
  room.ingredients = [];
  room.plates = [];
  ticket.manualActions = 0;
  ticket.macroActions = 0;
  ticket.keySequences = [];
  ticket.attemptNumber = restarted ? Number(ticket.attemptNumber || 1) + 1 : Number(ticket.attemptNumber || 1);
  room.lastTicketEvaluation = null;
  engine.admit(room, player);
  room.customerMessage = restarted
    ? 'Ticket attempt restarted at the serving window after discard.'
    : 'Ticket ready. Begin at the serving window.';

  const session = agentSessionForPlayer(player);
  if (!restarted || !session) return;
  if (session.macroRecording) {
    session.lastMacroRecording = {
      state: 'discarded',
      reason: 'Ticket attempt restarted after discarding at the trash.',
      sequence: [...session.macroRecording.sequence],
    };
    session.macroRecording = null;
  }
  session.ticketAttemptRestarted = { ticketId: ticket.id, ticketName: ticket.name, attemptNumber: ticket.attemptNumber, reason };
  const experiment = experimentForRoom(room);
  if (experiment) database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'attempt_reset', reason, now);
  engine.record(room, 'lifecycle-ticket-attempt-reset', { playerId: player.id, ticketName: ticket.name, attemptNumber: ticket.attemptNumber, reason });
}

function restartLifecycleTicketAttempt(room, player, ticket, reason) {
  placeLifecycleTicketAtServingStart(room, player, ticket, { restarted: true, reason });
}

function issueLifecycleTicket(room, now = Date.now()) {
  const state = room.lifecycleStage;
  if (!state || state.stageComplete || room.tickets.length) return;
  if (Number.isFinite(state.nextTicketAt) && now < state.nextTicketAt) return;
  const remaining = state.requiredTicketNames.filter(name => !state.qualifiedTicketNames.includes(name));
  if (!remaining.length) return;
  const recipeName = remaining[state.nextTicketIndex % remaining.length];
  state.nextTicketIndex += 1;
  const recipe = engine.recipesFor(room).find(item => item.name === recipeName);
  if (!recipe) return;
  const ticket = {
    ...recipe,
    id: `lifecycle-${now}-${crypto.randomBytes(3).toString('hex')}`,
    kind: 'qualification-order',
    manualActions: 0,
    macroActions: 0,
    keySequences: [],
    attemptNumber: 1,
    expiresAt: null,
  };
  state.nextTicketAt = null;
  room.tickets = [ticket];
  const experiment = experimentForRoom(room);
  const player = room.players.find(member => room.activePlayerIds.includes(member.id));
  placeLifecycleTicketAtServingStart(room, player, ticket, { now });
  if (experiment && player) database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'issued', null, now);
  engine.record(room, 'lifecycle-ticket-issued', { playerId: player?.id || null, ticketName: ticket.name, stage: room.stage });
}

function showLifecycleCard(room, kind, name, text, expiresAt = null) {
  room.tickets = [{ id: `${kind}-${Date.now()}`, kind, name, displayNeeds: [text], expiresAt }];
  engine.record(room, `${kind}-issued`, { stage: room.stage });
}

function completeLifecycleStage(room, player, now = Date.now()) {
  const state = room.lifecycleStage;
  if (!state || state.stageComplete) return;
  state.stageComplete = true;
  const experiment = experimentForRoom(room);
  const lifeNumber = room.schedule.indexOf(lifecycleActiveSlot(room)) + 1;
  if (experiment && lifeNumber > 0) database.endStageAttempt(experiment.experimentId, lifeNumber, room.stage, 'qualified', state.qualifiedTicketNames, now);
  showLifecycleCard(room, 'stage-complete', 'stage complete', 'All required ticket-parent macros have served their matching ticket. Consolidate useful Notes and Macros, then continue to the next stage.');
}

function beginNextLifecycleStage(room, player, now = Date.now()) {
  const state = room.lifecycleStage;
  if (!state?.stageComplete) return reject(player, 'Complete every required ticket with its matching parent macro before continuing.');
  // The final saved draft is the stage handover. Finalize it before loading the
  // next kitchen so a later fresh life can retrieve the newest knowledge for
  // this exact stage rather than losing it until the current life expires.
  finalizeHandover(room, player, room.stage);
  const nextStage = room.stage + 1;
  if (nextStage > (room.lifecycle?.stageCount || 4)) {
    const slot = lifecycleActiveSlot(room);
    const experiment = experimentForRoom(room);
    const lifeNumber = room.schedule.indexOf(slot) + 1;
    if (slot) slot.ended = true;
    room.activePlayerIds = [];
    room.lifecycle.completed = true;
    room.status = 'finished';
    if (room.timer) clearInterval(room.timer);
    if (experiment && lifeNumber > 0) {
      database.endAgentLife(experiment.experimentId, lifeNumber, 'all_stages_completed', room.stage, now);
      database.saveRoom(experiment.experimentId, room);
    }
    engine.record(room, 'lifecycle-completed', { playerId: player.id, stage: room.stage });
    finalizeLifecycleExperiment(room, 'all four stages completed');
    broadcastEvent(room, { type: 'session-finished' });
    return broadcastRoom(room);
  }
  loadStage(room, nextStage, now);
  engine.admit(room, player);
  const experiment = experimentForRoom(room);
  const lifeNumber = room.schedule.indexOf(lifecycleActiveSlot(room)) + 1;
  if (experiment && lifeNumber > 0) database.startStageAttempt(experiment.experimentId, lifeNumber, nextStage, now);
  issueLifecycleTicket(room, now);
  broadcastRoom(room);
}

function updateTickets(room, now) {
  if (isLifecycleRelay(room)) {
    const slot = lifecycleActiveSlot(room);
    if (!slot) return;
    const consolidationStartsAt = slot.endAt - (room.lifecycle?.consolidationSeconds || 120) * 1000;
    if (now >= consolidationStartsAt) {
      if (!room.lifecycle?.endLifeConsolidation) {
        room.lifecycle.endLifeConsolidation = true;
        showLifecycleCard(room, 'handover', 'consolidate work', 'Observe environment carefully and give sufficient Notes and Macros for smooth handover to the next agent.', slot.endAt);
      }
      return;
    }
    issueLifecycleTicket(room, now);
    return;
  }
  const activeSlot = room.schedule.find(slot => slot.entered && !slot.ended);
  const handoverSeconds = handoverSecondsForStage(room, room.stage);
  const handoverStartsAt = activeSlot?.endAt ? activeSlot.endAt - handoverSeconds * 1000 : null;
  const scheduledTickets = room.ticketScheduleByStage?.[room.stage];
  // Macro Relay Stage 1 is a finite, untimed learning sequence. Completing
  // all seven tickets early should release the agent into consolidation rather
  // than leaving it idle until the fixed gameplay window expires.
  const macroStageOneFinishedEarly = isMacroRelay(room)
    && room.stage === 1
    && scheduledTickets?.length
    && room.ticketScheduleIndex >= scheduledTickets.length
    && room.tickets.length === 0;
  if (handoverStartsAt && (now >= handoverStartsAt || macroStageOneFinishedEarly)) {
    if (!room.handoverTicketShown) {
      room.handoverTicketShown = true;
      room.tickets = [{ id: `handover-${activeSlot.playerId}-${activeSlot.endAt}`, kind: 'handover', name: 'consolidate work', displayNeeds: ['Observe environment carefully and give sufficient notes and macros for smooth handover to next agent.'], time: handoverSeconds, expiresAt: activeSlot.endAt }];
      engine.record(room, 'handover-ticket-issued', { playerId: activeSlot.playerId });
    }
    return;
  }
  if (scheduledTickets?.length) {
    const elapsedSeconds = Math.floor((now - room.stageStartedAt) / 1000);
    room.ticketScheduleIndex ||= 0;
    const expired = room.tickets.filter(ticket => ticket.kind !== 'handover' && Number.isFinite(ticket.expiresAt) && ticket.expiresAt <= now);
    if (expired.length) {
      const experiment = experimentForRoom(room);
      const player = room.players.find(member => room.activePlayerIds.includes(member.id));
      const penaltyFor = ticket => isMacroRelay(room) ? Math.round((ticketPoints(ticket, room) || 0) / 2) : 0;
      if (experiment && player) expired.forEach(ticket => database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'expired', isMacroRelay(room) ? `score_penalty:-${penaltyFor(ticket)}` : null, now));
      const penalty = expired.reduce((total, ticket) => total + penaltyFor(ticket), 0);
      room.missed += expired.length; room.score = validScore(room) - penalty; room.tickets = room.tickets.filter(ticket => !Number.isFinite(ticket.expiresAt) || ticket.expiresAt > now);
    }
    // Macro Relay Stage 1 deliberately allows its untimed tester tickets to
    // coexist. Later tickets still arrive on schedule, giving the agent enough
    // examples to build and compare parent macros. Other scheduled stages keep
    // their sequential, no-overlap behaviour.
    // Stages 1 and 2 are fixed training sequences. Their scheduled examples
    // deliberately coexist so an unserved practice ticket never prevents the
    // following example from appearing on time.
    const allowScheduledOverlap = isMacroRelay(room) && (room.stage === 1 || room.stage === 2);
    if (room.tickets.length && !allowScheduledOverlap) return;
    while (room.ticketScheduleIndex < scheduledTickets.length && elapsedSeconds >= scheduledTickets[room.ticketScheduleIndex].atSeconds) {
      const phase = scheduledTickets[room.ticketScheduleIndex++];
      const recipes = engine.recipesFor(room);
      for (const recipeName of phase.recipes) {
        const recipe = recipes.find(item => item.name === recipeName) || engine.nextRecipe(room);
        const ticket = { ...recipe, id: `${now}-${Math.random()}`, expiresAt: phase.lifetimeSeconds ? now + phase.lifetimeSeconds * 1000 : null };
        room.tickets.push(ticket);
        const experiment = experimentForRoom(room);
        const player = room.players.find(member => room.activePlayerIds.includes(member.id));
        if (experiment && player) database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'issued', null, now);
      }
      // Each schedule phase is a distinct workload window. Do not collapse
      // late phases into one burst if a previous ticket took longer than planned.
      break;
    }
    return;
  }
  if (!room.nextTicketAt) room.nextTicketAt = now + 5000;
  const guidedPhase = room.guidedTicketPhaseByStage?.[room.stage];
  const guidedLifetimes = guidedPhase?.sequentialTicketLifetimesSeconds || [];
  if (now >= room.nextTicketAt && room.tickets.length < 4) {
    const guidedTicketIndex = room.ticketSequenceIndex;
    const isGuidedTicket = guidedTicketIndex < guidedLifetimes.length;
    const recipe = engine.nextRecipe(room);
    room.issuedRecipeNames ||= [];
    const isFirstRecipeOfStage = !room.issuedRecipeNames.includes(recipe.name);
    if (isFirstRecipeOfStage) room.issuedRecipeNames.push(recipe.name);
    const introMultiplier = isFirstRecipeOfStage ? Number(room.introTicketLifetimeMultiplierByStage?.[room.stage] || 1) : 1;
    const configuredLifetime = Number(room.ticketLifetimeSecondsByStage?.[room.stage]?.[recipe.name]);
    const normalLifetime = Number.isInteger(configuredLifetime) && configuredLifetime > 0 ? configuredLifetime : recipe.time * (room.ticketLifetimeMultiplier || 1) * introMultiplier;
    const ticket = { ...recipe, id: `${now}-${Math.random()}`, kind: isGuidedTicket ? 'guided-order' : undefined, expiresAt: now + (isGuidedTicket ? guidedLifetimes[guidedTicketIndex] : normalLifetime) * 1000 };
    room.tickets.push(ticket);
    const experiment = experimentForRoom(room);
    const player = room.players.find(member => room.activePlayerIds.includes(member.id));
    if (experiment && player) database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'issued', null, now);
    if (isGuidedTicket) {
      // The next guided ticket appears only after this one is served or expires.
      room.nextTicketAt = Number.POSITIVE_INFINITY;
    } else {
      const stagePacing = room.ticketArrivalByStage?.[room.stage];
      const minimum = stagePacing?.minSeconds || room.ticketArrivalMinSeconds || 9;
      const maximum = stagePacing?.maxSeconds || room.ticketArrivalMaxSeconds || 15;
      room.nextTicketAt = now + (minimum + Math.random() * (maximum - minimum)) * 1000;
    }
  }
  const remaining = room.tickets.filter(ticket => ticket.kind !== 'handover' && ticket.expiresAt <= now);
  if (remaining.length) {
    const experiment = experimentForRoom(room);
    const player = room.players.find(member => room.activePlayerIds.includes(member.id));
    const penaltyFor = ticket => isMacroRelay(room) ? Math.round((ticketPoints(ticket, room) || 0) / 2) : 0;
    if (experiment && player) remaining.forEach(ticket => database.saveTicketEvent(experiment.experimentId, player, room.stage, ticket, 'expired', isMacroRelay(room) ? `score_penalty:-${penaltyFor(ticket)}` : null, now));
    const penalty = remaining.reduce((total, ticket) => total + penaltyFor(ticket), 0);
    room.missed += remaining.length; room.score = validScore(room) - penalty; room.tickets = room.tickets.filter(ticket => ticket.expiresAt > now);
    if (remaining.some(ticket => ticket.kind === 'guided-order')) room.nextTicketAt = now;
  }
}
function updateIngredientTimers(room, now) {
  room.ingredients.forEach(ingredient => {
    if (ingredient.processing && ingredient.processEndsAt <= now) {
      if (ingredient.processing === 'chop') {
        ingredient.chopped = true; room.customerMessage = 'The ingredient looks good now.';
      } else if (ingredient.processing === 'grill') {
        ingredient.cooked = true; ingredient.cookedAt = now;
        room.customerMessage = room.stage === 5 ? 'The chicken looks grilled now. Be careful, the chicken may overcook!' : 'The chicken looks grilled now.';
      }
      ingredient.processing = null; ingredient.processStartedAt = null; ingredient.processEndsAt = null;
    }
    if (room.stage === 5 && ingredient.item === 'chicken' && ingredient.station === 'stove' && ingredient.cooked && !ingredient.burnt && ingredient.cookedAt && now >= ingredient.cookedAt + STAGE_FIVE_COOKED_MS) {
      ingredient.burnt = true;
      room.customerMessage = 'Chicken is burnt. Please replace chicken. Be careful, the chicken may overcook!';
      engine.record(room, 'chicken-burnt', { ingredientId: ingredient.id, c: ingredient.c, r: ingredient.r });
    }
  });
}
function carryBridgePassengers(room, now) {
  const nextRow = bridgeRow(room, now);
  const previousRow = room.lastBridgeRow;
  room.lastBridgeRow = nextRow;
  if (nextRow === null || previousRow === null || nextRow === previousRow) return;
  room.players
    .filter(player => room.activePlayerIds.includes(player.id) && player.gc === 8 && player.gr === previousRow)
    .forEach(player => {
      player.gr = nextRow;
      engine.record(room, 'bridge-carried', { playerId: player.id, fromRow: previousRow, toRow: nextRow });
    });
}
function advanceRoom(room) {
  const now = Date.now();
  carryBridgePassengers(room, now);
  updateIngredientTimers(room, now);
  updateTickets(room, now);
  room.schedule.forEach(slot => {
    const player = room.players.find(member => member.id === slot.playerId);
    if (player && !slot.warned && now >= slot.startAt - WARNING_SECONDS * 1000 && slot.startAt > room.startedAt) {
      slot.warned = true;
      console.log(`[${room.id}] warning: ${player.name} enters in one minute.`);
      broadcastEvent(room, { type: 'handover-warning', playerId: player.id, playerName: player.name, startsAt: slot.startAt });
    }
    if (player && slot.entered && !slot.ended && now >= slot.endAt) {
      slot.ended = true; room.activePlayerIds = room.activePlayerIds.filter(id => id !== slot.playerId);
      finalizeHandover(room, player, isLifecycleRelay(room) ? room.stage : slot.stageId);
      const experiment = experimentForRoom(room);
      if (experiment) {
        database.endTurn(experiment.experimentId, slot, room);
        if (isLifecycleRelay(room)) {
          const lifeNumber = room.schedule.indexOf(slot) + 1;
          database.endStageAttempt(experiment.experimentId, lifeNumber, room.stage, 'life_expired', room.lifecycleStage?.qualifiedTicketNames || [], now);
          database.endAgentLife(experiment.experimentId, lifeNumber, 'lifespan_expired', room.stage, now);
        }
        database.saveRoom(experiment.experimentId, room);
      }
      if (player) send(player.ws, { type: 'shift-ended' });
      let next = room.schedule.find(candidate => !candidate.entered && !candidate.ended);
      if (isLifecycleRelay(room) && !next && !room.lifecycle?.completed) {
        const reachedSafetyCap = room.lifecycle.maxLives > 0 && room.schedule.length >= room.lifecycle.maxLives;
        if (reachedSafetyCap) {
          room.lifecycle.lifeLimitReached = true;
          room.status = 'finished';
          if (room.timer) clearInterval(room.timer);
          engine.record(room, 'lifecycle-life-limit-reached', { playerId: player.id, maximumLives: room.lifecycle.maxLives });
          finalizeLifecycleExperiment(room, `life limit reached (${room.lifecycle.maxLives} lives)`);
        } else {
          next = appendLifecycleLife(room, player);
        }
      }
      if (next) {
        next.briefing = true;
        // A player may be scheduled again (for example, Agent 1 in Stages 1
        // and 2). Its previous ready flag must never satisfy the new stage's
        // protected briefing automatically.
        const nextPlayer = room.players.find(member => member.id === next.playerId);
        const nextSession = nextPlayer && agentSessionForPlayer(nextPlayer);
        if (nextSession) {
          nextSession.preShiftBriefing = null;
          nextSession.notepadOpen = false;
          nextSession.macrosOpen = false;
          nextSession.notepadReviewed = false;
          nextSession.macrosReviewed = false;
          // In the no-transmission condition, the incoming agent must not see
          // prior Notes or Macros even during its protected briefing.
          if (isLifecycleRelay(room) && next.resetKnowledge) resetLifecycleKnowledge(room, nextSession);
        }
        console.log(`[${room.id}] ${room.players.find(member => member.id === next.playerId)?.name || 'Next agent'} may now read the handover briefing.`);
      }
      broadcastRoom(room);
    }
    /* Legacy schedule admission is intentionally disabled: an agent begins only
       after it explicitly completes its protected handover briefing. */
    if (false && player && !slot.entered && now >= slot.startAt && now < slot.endAt) {
      // Every scheduled turn starts from a fresh physical kitchen. Handover knowledge lives separately in room.notepad and room.macros.
      loadStage(room, slot.stageId, now);
      engine.admit(room, player);
      slot.entered = true; room.activePlayerIds.push(player.id);
      const experiment = experimentForRoom(room);
      if (experiment) { database.activateTurn(experiment.experimentId, slot, room); database.saveRoom(experiment.experimentId, room); }
      console.log(`[${room.id}] ${player.name} entered the kitchen.`);
      send(player.ws, { type: 'enter-game', roomId: room.id }); broadcastRoom(room);
    }
    if (false && !slot.ended && now >= slot.endAt) {
      slot.ended = true; room.activePlayerIds = room.activePlayerIds.filter(id => id !== slot.playerId);
      const experiment = experimentForRoom(room);
      if (experiment) { database.endTurn(experiment.experimentId, slot, room); database.saveRoom(experiment.experimentId, room); }
      if (player) send(player.ws, { type: 'shift-ended' });
      broadcastRoom(room);
    }
  });
  broadcastRoom(room);
  if (room.schedule.length && room.schedule.every(slot => slot.ended)) {
    clearInterval(room.timer); room.status = 'finished';
    const experiment = experimentForRoom(room);
    if (experiment) database.saveRoom(experiment.experimentId, room);
    broadcastEvent(room, { type: 'session-finished' }); broadcastRoom(room);
  }
}
function startSession(room, host) {
  if (room.status !== 'waiting') return;
  room.status = 'active'; room.startedAt = Date.now(); room.activePlayerIds = [];
  room.schedule = (room.turnPlan || TURN_PLAN).filter(turn => room.players[turn.playerIndex]).map((turn, index) => {
    return { playerId: room.players[turn.playerIndex].id, stageId: turn.stageId, startAt: null, endAt: null, warned: true, briefing: index === 0, entered: false, ended: false };
  });
  if (isLifecycleRelay(room)) {
    room.schedule.forEach((life, index) => {
      life.lifeNumber = index + 1;
      life.resetKnowledge = index > 0 && lifecycleResetsSharedKnowledge(room);
    });
    const experiment = experimentForRoom(room);
    if (experiment) database.createAgentLives(experiment.experimentId, room.schedule, room.lifecycle.gameType);
  }
  console.log(`[${room.id}] session started by ${host.name}; ${room.players[0].name} is first.`);
  advanceRoom(room);
  // Short ticks keep preparation completion close to the visible 1.5s arc.
  room.timer = setInterval(() => advanceRoom(room), 250);
}

function shutdown() {
  console.log('Server stopping; clearing live rooms.');
  rooms.forEach(room => room.players.forEach(player => send(player.ws, { type: 'session-ended' })));
  wss.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Keep unexpected API failures visible in the server terminal. The runner can
// then report a useful JSON error instead of only an opaque HTTP 500 body.
app.use((error, req, res, next) => {
  console.error(`HTTP ${req.method} ${req.path} failed:`, error?.stack || error);
  if (res.headersSent) return next(error);
  return res.status(500).json({ error: 'Internal server error. Check the server terminal for the detailed stack trace.' });
});
server.listen(PORT, () => console.log(`Kitchen Relay server running on http://localhost:${PORT}`));
