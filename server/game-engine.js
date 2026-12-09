const TURN_PLAN = [
  { playerIndex: 0, stageId: 1 }, { playerIndex: 0, stageId: 2 },
  { playerIndex: 1, stageId: 3 }, { playerIndex: 2, stageId: 4 },
  { playerIndex: 3, stageId: 5 },
];

const STAGE_ONE_RECIPES = [
  { name: 'Garden Salad', needs: ['tomato', 'lettuce'], displayNeeds: ['tomato', 'lettuce'], points: 70, time: 42 },
  { name: 'Vegan Burger', needs: ['bun', 'tomato', 'lettuce'], displayNeeds: ['bun', 'garden salad'], points: 90, time: 48 },
];
const STAGE_TWO_RECIPES = STAGE_ONE_RECIPES.map(recipe => ({ ...recipe, needs: recipe.needs.map(item => item === 'lettuce' ? 'pickle' : item) }));
const STAGE_FOUR_RECIPES = [
  ...STAGE_TWO_RECIPES,
  { name: 'Chicken Burger', needs: ['bun', 'chicken', 'tomato', 'pickle'], displayNeeds: ['vegan burger', 'grilled chicken'], points: 120, time: 55 },
];
const STAGE_FIVE_RECIPES = STAGE_FOUR_RECIPES;
const MACRO_STAGE_TWO_RECIPES = STAGE_ONE_RECIPES.map(recipe => ({ ...recipe, needs: recipe.needs.map(item => item === 'lettuce' ? 'pickle' : item) }));
const MACRO_LATER_RECIPES = STAGE_FOUR_RECIPES;
const STAGES = {
  1: { id: 1, name: 'Stage 1', recipes: STAGE_ONE_RECIPES },
  2: { id: 2, name: 'Stage 2', recipes: STAGE_TWO_RECIPES },
  3: { id: 3, name: 'Stage 3', recipes: STAGE_TWO_RECIPES },
  4: { id: 4, name: 'Stage 4', recipes: STAGE_FOUR_RECIPES },
  5: { id: 5, name: 'Stage 5', recipes: STAGE_FIVE_RECIPES },
};

const COLS = 17;
const ROWS = 10;
function bridgeRow(room, now = Date.now()) {
  // The four-stage relay no longer uses a bridge. Keep this function so older
  // observers can still request bridgeRow without special-case failures.
  return null;
}

function stageMap(stageId, room, now = Date.now()) {
  const tiles = Array.from({ length: ROWS }, (_, r) => Array.from({ length: COLS }, (_, c) => ({ type: r === 0 || r === ROWS - 1 || c === 0 || c === COLS - 1 ? 'counter' : 'floor' })));
  const set = (c, r, type) => { tiles[r][c].type = type; };
  if (room.gameMode === 'macro-relay-v1' || room.gameMode === 'lifecycle-relay-v1') {
    // Stages 2 and 3 deliberately share these landmarks. Stage 2 changes the
    // ingredient and layout; Stage 3 adds chopping, not logistics. Stage 4
    // then adds chicken and stoves as the next isolated regression.
    if (stageId === 1) {
      set(2, 0, 'crate_tomato'); set(4, 0, 'crate_lettuce'); set(6, 0, 'crate_bun');
      set(5, ROWS - 1, 'stove'); set(6, ROWS - 1, 'stove'); set(11, 0, 'plates');
    } else {
      const layout = hashSeed(room.id) % 2;
      const landmarks = layout === 0
        ? { bun: 3, tomato: 6, pickle: 9, chicken: 11, plates: 14, boards: [3, 4], stoves: [6, 7] }
        : { bun: 5, tomato: 9, pickle: 12, chicken: 3, plates: 15, boards: [10, 11], stoves: [13, 14] };
      set(landmarks.bun, 0, 'crate_bun'); set(landmarks.tomato, 0, 'crate_tomato'); set(landmarks.pickle, 0, 'crate_pickle'); set(landmarks.plates, 0, 'plates');
      if (stageId >= 3) landmarks.boards.forEach(c => set(c, ROWS - 1, 'board'));
      if (stageId >= 4) { set(landmarks.chicken, 0, 'crate_chicken'); landmarks.stoves.forEach(c => set(c, ROWS - 1, 'stove')); }
    }
    set(0, 5, 'trash'); set(COLS - 1, 5, 'serve');
  } else if (stageId >= 3) {
    set(2, 0, 'crate_tomato'); set(4, 0, 'crate_pickle'); set(6, 0, 'crate_bun');
    set(10, 0, 'board'); set(11, 0, 'board'); if (stageId >= 4) { set(7, 0, 'crate_chicken'); set(13, 0, 'stove'); set(14, 0, 'stove'); } set(11, ROWS - 1, 'plates');
    set(0, 5, 'trash'); set(COLS - 1, 5, 'serve');
  } else {
    set(2, 0, 'crate_tomato'); set(4, 0, 'crate_lettuce'); set(6, 0, 'crate_bun'); if (stageId === 2) set(8, 0, 'crate_chicken');
    if (stageId === 2) { set(2, ROWS - 1, 'board'); set(3, ROWS - 1, 'board'); }
    set(5, ROWS - 1, 'stove'); set(6, ROWS - 1, 'stove');
    set(11, 0, 'plates'); set(0, 5, 'trash'); set(COLS - 1, 5, 'serve');
  }
  return tiles;
}

function hashSeed(value) {
  let hash = 2166136261;
  for (const char of String(value)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

class GameEngine {
  createRoom(id) {
    return { id, players: [], notepad: { text: '', author: null, updatedAt: null, revision: 0 }, macros: [], researcherPanel: null, score: 0, completedTickets: 0, missed: 0, buns: [], nextBunId: 1, ingredients: [], nextIngredientId: 1, plates: [], nextPlateId: 1, tickets: [], nextTicketAt: null, ticketSequenceIndex: 0, issuedRecipeNames: [], handoverTicketShown: false, stage: 1, stageStartedAt: Date.now(), customerMessage: '', status: 'waiting', hostId: null, activePlayerIds: [], schedule: [], timer: null, eventLog: [], rngState: hashSeed(id) };
  }

  map(room, now) { return stageMap(room.stage, room, now); }
  bridgeRow(room, now) { return bridgeRow(room, now); }
  tileAt(room, c, r, now) { return this.map(room, now)[r]?.[c] || null; }
  isWalkable(room, c, r, now) { return ['floor', 'bridge'].includes(this.tileAt(room, c, r, now)?.type); }
  isDropTile(room, c, r, now) { return this.tileAt(room, c, r, now)?.type === 'floor'; }
  spawnFor(room, playerId) {
    const player = room.players.find(member => member.id === playerId);
    // Agents begin beside the serving window so their initial macro work can
    // concentrate on composing a complete order rather than a long approach.
    const servingApproach = { gc: COLS - 2, gr: 5, dir: { x: 1, y: 0 } };
    if (player?.agent && this.isWalkable(room, servingApproach.gc, servingApproach.gr)) return servingApproach;
    const index = Math.max(0, room.players.findIndex(player => player.id === playerId));
    return { gc: COLS - 2 - (index % 2), gr: ROWS - 2 - Math.floor(index / 2), dir: { x: 0, y: 1 } };
  }
  admit(room, player) { Object.assign(player, this.spawnFor(room, player.id)); }
  move(room, player, state) {
    const gc = Number(state.gc), gr = Number(state.gr);
    if (!Number.isInteger(gc) || !Number.isInteger(gr) || !this.isWalkable(room, gc, gr)) return false;
    const distance = Math.abs(gc - player.gc) + Math.abs(gr - player.gr);
    if (distance > 1) return false;
    player.gc = gc; player.gr = gr;
    if (state.dir && Number.isFinite(state.dir.x) && Number.isFinite(state.dir.y)) player.dir = { x: state.dir.x, y: state.dir.y };
    this.record(room, 'move', { playerId: player.id, gc, gr });
    return true;
  }
  resetStage(room, stageId, now = Date.now()) {
    room.stage = stageId; room.stageStartedAt = now;
    // Physical state and performance are measured independently for every
    // stage. Shared cultural knowledge deliberately lives outside this reset.
    room.score = 0; room.completedTickets = 0; room.missed = 0;
    room.buns = []; room.ingredients = []; room.plates = []; room.tickets = []; room.nextTicketAt = now + 5000; room.ticketSequenceIndex = 0; room.ticketScheduleIndex = 0; room.issuedRecipeNames = []; room.handoverTicketShown = false;
    room.customerMessage = stageId === 2 && (room.gameMode === 'macro-relay-v1' || room.gameMode === 'lifecycle-relay-v1')
      ? 'Lettuce may be replaced by pickles.'
      : stageId >= 2 ? 'A new customer is waiting.' : '';
    this.record(room, 'stage-reset', { stageId });
  }
  nextRecipe(room) {
    if (room.gameMode === 'macro-relay-v1' || room.gameMode === 'lifecycle-relay-v1') {
      const recipes = this.recipesFor(room);
      room.rngState = (Math.imul(room.rngState, 1664525) + 1013904223) >>> 0;
      return recipes[room.rngState % recipes.length];
    }
    if (room.stage === 1) {
      const sequence = [STAGE_ONE_RECIPES[0], STAGE_ONE_RECIPES[0], STAGE_ONE_RECIPES[1], STAGE_ONE_RECIPES[1]];
      if (room.ticketSequenceIndex < sequence.length) return sequence[room.ticketSequenceIndex++];
    }
    if (room.stage === 2 || room.stage === 3 || room.stage === 4) {
      const recipes = STAGES[room.stage].recipes;
      const sequence = recipes;
      if (room.ticketSequenceIndex < sequence.length) return sequence[room.ticketSequenceIndex++];
    }
    room.rngState = (Math.imul(room.rngState, 1664525) + 1013904223) >>> 0;
    const recipes = STAGES[room.stage].recipes;
    return recipes[room.rngState % recipes.length];
  }
  recipesFor(room) {
    if (room.gameMode === 'macro-relay-v1' || room.gameMode === 'lifecycle-relay-v1') {
      if (room.stage === 1) return STAGE_ONE_RECIPES;
      if (room.stage === 2 || room.stage === 3) return MACRO_STAGE_TWO_RECIPES;
      return MACRO_LATER_RECIPES;
    }
    return STAGES[room.stage].recipes;
  }
  record(room, type, details = {}) { room.eventLog.push({ at: Date.now(), type, ...details }); }
}

module.exports = { GameEngine, TURN_PLAN, STAGES, COLS, ROWS };
