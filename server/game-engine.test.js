const test = require('node:test');
const assert = require('node:assert/strict');
const { GameEngine } = require('./game-engine');

test('the same room seed produces the same ticket sequence', () => {
  const engine = new GameEngine();
  const first = engine.createRoom('KITCHEN-SEED');
  const second = engine.createRoom('KITCHEN-SEED');
  assert.equal(engine.nextRecipe(first).name, engine.nextRecipe(second).name);
  assert.equal(engine.nextRecipe(first).name, engine.nextRecipe(second).name);
});

test('stage reset keeps shared knowledge but clears the physical world', () => {
  const engine = new GameEngine();
  const room = engine.createRoom('KITCHEN-RESET');
  room.notepad = { text: 'Use the bridge.', author: 'Codex', updatedAt: 1, revision: 1 }; room.macros.push({ name: 'cross' });
  room.buns.push({ id: 1 }); room.ingredients.push({ id: 1 }); room.plates.push({ id: 1 }); room.tickets.push({ id: 'ticket' });
  engine.resetStage(room, 3, 1000);
  assert.equal(room.stage, 3);
  assert.equal(room.notepad.text, 'Use the bridge.'); assert.equal(room.macros.length, 1);
  assert.equal(room.buns.length, 0); assert.equal(room.ingredients.length, 0); assert.equal(room.plates.length, 0); assert.equal(room.tickets.length, 0);
});

test('Stage 3 introduces boards without chicken or stoves; Stage 4 adds them', () => {
  const engine = new GameEngine();
  const room = engine.createRoom('KITCHEN-PREPARATION');
  room.gameMode = 'lifecycle-relay-v1';
  engine.resetStage(room, 3, 0);
  const stageThree = engine.map(room, 0).flat();
  assert.equal(stageThree.some(tile => tile.type === 'board'), true);
  assert.equal(stageThree.some(tile => tile.type === 'crate_chicken'), false);
  assert.equal(stageThree.some(tile => tile.type === 'stove'), false);
  assert.equal(stageThree.some(tile => tile.type === 'bridge' || tile.type === 'abyss'), false);

  engine.resetStage(room, 4, 0);
  const stageFour = engine.map(room, 0).flat();
  assert.equal(stageFour.some(tile => tile.type === 'crate_chicken'), true);
  assert.equal(stageFour.some(tile => tile.type === 'stove'), true);
  assert.equal(stageFour.some(tile => tile.type === 'bridge' || tile.type === 'abyss'), false);
});
