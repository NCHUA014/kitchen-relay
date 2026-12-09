const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const environment = String(process.env.APP_ENV || 'uat').toLowerCase();
if (!['iwt', 'uat'].includes(environment)) throw new Error('APP_ENV must be either "iwt" or "uat".');

const dataDirectory = path.join(__dirname, 'data');
fs.mkdirSync(dataDirectory, { recursive: true });
const filePath = path.join(dataDirectory, `${environment}.sqlite`);
const db = new DatabaseSync(filePath);
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS experiments (
    experiment_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, environment TEXT NOT NULL,
    created_at TEXT NOT NULL, status TEXT NOT NULL, handover_style TEXT NOT NULL DEFAULT 'living-freeform', stage INTEGER NOT NULL, score INTEGER NOT NULL DEFAULT 0,
    missed INTEGER NOT NULL DEFAULT 0, finalised_at TEXT
  );
  CREATE TABLE IF NOT EXISTS agents (
    experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id), agent_id INTEGER NOT NULL,
    brand TEXT NOT NULL, PRIMARY KEY (experiment_id, agent_id)
  );
  CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
    agent_id INTEGER NOT NULL, stage INTEGER NOT NULL, sequence INTEGER NOT NULL,
    starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, status TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
    agent_id INTEGER NOT NULL, brand TEXT NOT NULL, occurred_at TEXT NOT NULL, kind TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS knowledge_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
    agent_id INTEGER, kind TEXT NOT NULL, occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_events_experiment_time ON agent_events(experiment_id, occurred_at);
  CREATE INDEX IF NOT EXISTS idx_knowledge_experiment_time ON knowledge_revisions(experiment_id, occurred_at);
`);
db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(1, new Date().toISOString());

const migrationTwo = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 2').get();
if (!migrationTwo) {
  db.exec(`
    ALTER TABLE turns ADD COLUMN score_at_start INTEGER;
    ALTER TABLE turns ADD COLUMN missed_at_start INTEGER;
    ALTER TABLE turns ADD COLUMN score_at_end INTEGER;
    ALTER TABLE turns ADD COLUMN missed_at_end INTEGER;
    ALTER TABLE turns ADD COLUMN first_successful_serve_at TEXT;
    CREATE TABLE ticket_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      turn_id INTEGER REFERENCES turns(id), agent_id INTEGER, stage INTEGER NOT NULL,
      ticket_id TEXT NOT NULL, ticket_name TEXT NOT NULL, event_kind TEXT NOT NULL,
      occurred_at TEXT NOT NULL, reason TEXT
    );
    CREATE TABLE notepad_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      turn_id INTEGER REFERENCES turns(id), agent_id INTEGER NOT NULL, stage INTEGER NOT NULL,
      revision INTEGER NOT NULL, text TEXT NOT NULL, saved_at TEXT NOT NULL
    );
    CREATE TABLE macro_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      turn_id INTEGER REFERENCES turns(id), agent_id INTEGER NOT NULL, stage INTEGER NOT NULL,
      macro_id TEXT NOT NULL, macro_name TEXT NOT NULL, shortcut TEXT NOT NULL,
      sequence_json TEXT NOT NULL, event_kind TEXT NOT NULL, finalised_at TEXT NOT NULL
    );
    CREATE TABLE macro_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      turn_id INTEGER REFERENCES turns(id), agent_id INTEGER NOT NULL, stage INTEGER NOT NULL,
      macro_id TEXT NOT NULL, macro_name TEXT NOT NULL, shortcut TEXT NOT NULL,
      used_at TEXT NOT NULL, ended_at TEXT, blocked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_ticket_events_turn_time ON ticket_events(turn_id, occurred_at);
    CREATE INDEX idx_notepad_revisions_turn_time ON notepad_revisions(turn_id, saved_at);
    CREATE INDEX idx_macro_revisions_turn_time ON macro_revisions(turn_id, finalised_at);
    CREATE INDEX idx_macro_runs_turn_time ON macro_runs(turn_id, used_at);
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(2, new Date().toISOString());
}

const migrationThree = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 3').get();
if (!migrationThree) {
  db.exec(`
    CREATE TABLE agent_configurations (
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      agent_id INTEGER NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      temperature REAL,
      prompt_version TEXT NOT NULL,
      configured_at TEXT NOT NULL,
      PRIMARY KEY (experiment_id, agent_id)
    );
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(3, new Date().toISOString());
}

const migrationFour = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 4').get();
if (!migrationFour) {
  db.exec(`
    ALTER TABLE turns ADD COLUMN completed_tickets_at_start INTEGER;
    ALTER TABLE turns ADD COLUMN completed_tickets_at_end INTEGER;
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(4, new Date().toISOString());
}

const migrationFive = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 5').get();
if (!migrationFive) {
  db.exec(`
    CREATE TABLE react_trail_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      turn_id INTEGER REFERENCES turns(id),
      agent_id INTEGER NOT NULL,
      stage INTEGER NOT NULL,
      recorded_at TEXT NOT NULL,
      summary TEXT NOT NULL
    );
    CREATE INDEX idx_react_trail_entries_turn_time ON react_trail_entries(turn_id, recorded_at);
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(5, new Date().toISOString());
}

const migrationSix = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 6').get();
if (!migrationSix) {
  const hasHandoverStyle = db.prepare("SELECT 1 FROM pragma_table_info('experiments') WHERE name = 'handover_style'").get();
  if (!hasHandoverStyle) db.exec("ALTER TABLE experiments ADD COLUMN handover_style TEXT NOT NULL DEFAULT 'living-freeform';");
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(6, new Date().toISOString());
}

const migrationSeven = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 7').get();
if (!migrationSeven) {
  const hasStudyMode = db.prepare("SELECT 1 FROM pragma_table_info('experiments') WHERE name = 'study_mode'").get();
  if (!hasStudyMode) db.exec("ALTER TABLE experiments ADD COLUMN study_mode TEXT NOT NULL DEFAULT 'legacy';");
  db.exec(`
    DROP VIEW IF EXISTS stage_outcomes;
    CREATE VIEW stage_outcomes AS
    SELECT
      t.experiment_id,
      e.study_mode,
      e.handover_style,
      t.stage,
      t.sequence,
      t.agent_id,
      a.brand AS agent_brand,
      t.status,
      t.starts_at,
      t.ends_at,
      t.score_at_end AS score,
      t.completed_tickets_at_end AS completed_tickets,
      t.missed_at_end AS missed_tickets,
      (SELECT COUNT(*) FROM ticket_events te WHERE te.turn_id = t.id AND te.event_kind = 'served') AS served_events,
      (SELECT COUNT(*) FROM ticket_events te WHERE te.turn_id = t.id AND te.event_kind = 'failed_serve') AS failed_serves,
      (SELECT COUNT(*) FROM macro_runs mr WHERE mr.turn_id = t.id) AS macro_runs,
      (SELECT COUNT(*) FROM macro_runs mr WHERE mr.turn_id = t.id AND mr.ended_at IS NOT NULL AND mr.blocked = 0) AS macro_runs_succeeded,
      (SELECT COUNT(*) FROM macro_runs mr WHERE mr.turn_id = t.id AND mr.blocked = 1) AS macro_runs_blocked,
      (SELECT COUNT(*) FROM macro_revisions mr WHERE mr.turn_id = t.id AND mr.event_kind = 'macro-create') AS macros_created,
      (SELECT COUNT(*) FROM macro_revisions mr WHERE mr.turn_id = t.id AND mr.event_kind = 'macro-edit') AS macros_edited,
      (SELECT COUNT(*) FROM macro_revisions mr WHERE mr.turn_id = t.id AND mr.event_kind = 'macro-delete') AS macros_deleted,
      (SELECT COUNT(*) FROM notepad_revisions nr WHERE nr.turn_id = t.id) AS notepad_saves,
      t.first_successful_serve_at
    FROM turns t
    JOIN experiments e ON e.experiment_id = t.experiment_id
    LEFT JOIN agents a ON a.experiment_id = t.experiment_id AND a.agent_id = t.agent_id;
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(7, new Date().toISOString());
}

const migrationEight = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 8').get();
if (!migrationEight) {
  db.exec(`
    CREATE TABLE macro_recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      turn_id INTEGER REFERENCES turns(id),
      agent_id INTEGER NOT NULL,
      stage INTEGER NOT NULL,
      macro_id TEXT NOT NULL,
      macro_name TEXT NOT NULL,
      shortcut TEXT NOT NULL,
      sequence_json TEXT NOT NULL,
      start_contract_json TEXT NOT NULL,
      end_contract_json TEXT NOT NULL,
      recording_kind TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX idx_macro_recordings_turn_time ON macro_recordings(turn_id, recorded_at);
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(8, new Date().toISOString());
}

const migrationNine = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 9').get();
if (!migrationNine) {
  db.exec(`
    CREATE TABLE agent_lives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
      life_number INTEGER NOT NULL,
      agent_id INTEGER NOT NULL,
      game_type TEXT NOT NULL,
      starts_at TEXT,
      work_ends_at TEXT,
      ends_at TEXT,
      end_reason TEXT,
      highest_stage INTEGER NOT NULL DEFAULT 1,
      UNIQUE(experiment_id, life_number)
    );
    CREATE TABLE stage_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      life_id INTEGER NOT NULL REFERENCES agent_lives(id),
      stage INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      status TEXT NOT NULL,
      qualified_ticket_names_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX idx_agent_lives_experiment ON agent_lives(experiment_id, life_number);
    CREATE INDEX idx_stage_attempts_life_stage ON stage_attempts(life_id, stage);
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(9, new Date().toISOString());
}

// Lifecycle Relay needs compact, per-agent-life outcomes in addition to the
// existing chronological evidence tables. These fields are maintained by the
// server as events happen, so later analysis does not need to reconstruct the
// headline measures from every raw event.
const migrationTen = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 10').get();
if (!migrationTen) {
  db.exec(`
    ALTER TABLE experiments ADD COLUMN cumulative_ticket_score INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_lives ADD COLUMN stages_completed INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_lives ADD COLUMN stage_times_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE agent_lives ADD COLUMN failed_serves INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_lives ADD COLUMN macro_invocations INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_lives ADD COLUMN cumulative_ticket_score INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_lives ADD COLUMN react_trail_text TEXT NOT NULL DEFAULT '';
  `);
  db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(10, new Date().toISOString());
}

const statements = {
  insertExperiment: db.prepare('INSERT INTO experiments (experiment_id, room_id, environment, created_at, status, handover_style, study_mode, stage, score, missed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  insertAgent: db.prepare('INSERT INTO agents (experiment_id, agent_id, brand) VALUES (?, ?, ?)'),
  insertTurn: db.prepare('INSERT INTO turns (experiment_id, agent_id, stage, sequence, starts_at, ends_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  updateExperiment: db.prepare('UPDATE experiments SET status = ?, stage = ?, score = ?, missed = ?, finalised_at = ? WHERE experiment_id = ?'),
  addExperimentCumulativeScore: db.prepare('UPDATE experiments SET cumulative_ticket_score = cumulative_ticket_score + ? WHERE experiment_id = ?'),
  updateTurn: db.prepare('UPDATE turns SET status = ? WHERE experiment_id = ? AND agent_id = ? AND stage = ?'),
  activateTurn: db.prepare('UPDATE turns SET status = ?, starts_at = ?, ends_at = ?, score_at_start = ?, completed_tickets_at_start = ?, missed_at_start = ? WHERE experiment_id = ? AND agent_id = ? AND stage = ?'),
  endTurn: db.prepare('UPDATE turns SET status = ?, score_at_end = ?, completed_tickets_at_end = ?, missed_at_end = ? WHERE experiment_id = ? AND agent_id = ? AND stage = ?'),
  setFirstServe: db.prepare('UPDATE turns SET first_successful_serve_at = COALESCE(first_successful_serve_at, ?) WHERE experiment_id = ? AND agent_id = ? AND stage = ?'),
  findTurn: db.prepare('SELECT id FROM turns WHERE experiment_id = ? AND agent_id = ? AND stage = ?'),
  insertEvent: db.prepare('INSERT INTO agent_events (experiment_id, agent_id, brand, occurred_at, kind, payload_json) VALUES (?, ?, ?, ?, ?, ?)'),
  insertKnowledge: db.prepare('INSERT INTO knowledge_revisions (experiment_id, agent_id, kind, occurred_at, payload_json) VALUES (?, ?, ?, ?, ?)'),
  insertTicketEvent: db.prepare('INSERT INTO ticket_events (experiment_id, turn_id, agent_id, stage, ticket_id, ticket_name, event_kind, occurred_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  insertNotepadRevision: db.prepare('INSERT INTO notepad_revisions (experiment_id, turn_id, agent_id, stage, revision, text, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  insertMacroRevision: db.prepare('INSERT INTO macro_revisions (experiment_id, turn_id, agent_id, stage, macro_id, macro_name, shortcut, sequence_json, event_kind, finalised_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  insertMacroRun: db.prepare('INSERT INTO macro_runs (experiment_id, turn_id, agent_id, stage, macro_id, macro_name, shortcut, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  finishMacroRun: db.prepare('UPDATE macro_runs SET ended_at = ?, blocked = ? WHERE id = ?'),
  insertMacroRecording: db.prepare('INSERT INTO macro_recordings (experiment_id, turn_id, agent_id, stage, macro_id, macro_name, shortcut, sequence_json, start_contract_json, end_contract_json, recording_kind, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  insertReactTrailEntry: db.prepare('INSERT INTO react_trail_entries (experiment_id, turn_id, agent_id, stage, recorded_at, summary) VALUES (?, ?, ?, ?, ?, ?)'),
  upsertAgentConfiguration: db.prepare('INSERT OR REPLACE INTO agent_configurations (experiment_id, agent_id, provider, model, temperature, prompt_version, configured_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  insertAgentLife: db.prepare('INSERT INTO agent_lives (experiment_id, life_number, agent_id, game_type) VALUES (?, ?, ?, ?)'),
  activateAgentLife: db.prepare('UPDATE agent_lives SET starts_at = ?, work_ends_at = ?, ends_at = ?, highest_stage = 1 WHERE experiment_id = ? AND life_number = ?'),
  endAgentLife: db.prepare('UPDATE agent_lives SET ends_at = ?, end_reason = ?, highest_stage = ? WHERE experiment_id = ? AND life_number = ?'),
  findAgentLife: db.prepare('SELECT id FROM agent_lives WHERE experiment_id = ? AND life_number = ?'),
  findAgentLifeSummary: db.prepare('SELECT stage_times_json, react_trail_text FROM agent_lives WHERE experiment_id = ? AND life_number = ?'),
  updateAgentLifeStageSummary: db.prepare('UPDATE agent_lives SET stages_completed = stages_completed + ?, highest_stage = MAX(highest_stage, ?), stage_times_json = ? WHERE experiment_id = ? AND life_number = ?'),
  addAgentLifeFailedServe: db.prepare('UPDATE agent_lives SET failed_serves = failed_serves + 1 WHERE experiment_id = ? AND life_number = ?'),
  addAgentLifeMacroInvocation: db.prepare('UPDATE agent_lives SET macro_invocations = macro_invocations + 1 WHERE experiment_id = ? AND life_number = ?'),
  addAgentLifeScore: db.prepare('UPDATE agent_lives SET cumulative_ticket_score = cumulative_ticket_score + ? WHERE experiment_id = ? AND life_number = ?'),
  updateAgentLifeReactTrail: db.prepare('UPDATE agent_lives SET react_trail_text = ? WHERE experiment_id = ? AND life_number = ?'),
  insertStageAttempt: db.prepare('INSERT INTO stage_attempts (life_id, stage, started_at, status) VALUES (?, ?, ?, ?)'),
  endStageAttempt: db.prepare('UPDATE stage_attempts SET ended_at = ?, status = ?, qualified_ticket_names_json = ? WHERE life_id = ? AND stage = ? AND ended_at IS NULL'),
};

function iso(ms = Date.now()) { return new Date(ms).toISOString(); }

// Live game state is authoritative in memory, but persistence must never turn
// an interrupted or malformed metric into SQLite NULL. Keep this guard at the
// database boundary as a final safeguard for a long-running relay.
function wholeMetric(value, label, room) {
  if (Number.isFinite(value)) return Math.trunc(value);
  console.error(`Invalid room ${label} during persistence; restoring it to 0.`, { value, roomId: room?.id, stage: room?.stage });
  return 0;
}

function createExperiment(experiment, room, sessions) {
  statements.insertExperiment.run(experiment, room.id, environment, iso(), room.status, room.handoverStyle || 'living-freeform', room.gameMode || 'legacy', room.stage, room.score, room.missed);
  sessions.forEach(session => statements.insertAgent.run(experiment, session.player.id, session.brand));
}

function saveTurns(experiment, schedule) {
  schedule.forEach((turn, sequence) => statements.insertTurn.run(experiment, turn.playerId, turn.stageId, sequence, iso(turn.startAt), iso(turn.endAt), 'scheduled'));
}

function saveRoom(experiment, room) {
  const score = wholeMetric(room.score, 'score', room);
  const missed = wholeMetric(room.missed, 'missed count', room);
  // Repair the live state too, so subsequent server actions and observer
  // payloads agree with the persisted experiment.
  room.score = score;
  room.missed = missed;
  statements.updateExperiment.run(room.status, room.stage, score, missed, room.status === 'finished' ? iso() : null, experiment);
}

function saveTurnStatus(experiment, turn, status) { statements.updateTurn.run(status, experiment, turn.playerId, turn.stageId); }
function turnId(experiment, agentId, stage) { return statements.findTurn.get(experiment, agentId, stage)?.id || null; }
function activateTurn(experiment, turn, room) { statements.activateTurn.run('active', iso(turn.startAt), iso(turn.endAt), wholeMetric(room.score, 'score', room), wholeMetric(room.completedTickets, 'completed ticket count', room), wholeMetric(room.missed, 'missed count', room), experiment, turn.playerId, turn.stageId); }
function endTurn(experiment, turn, room) { statements.endTurn.run('ended', wholeMetric(room.score, 'score', room), wholeMetric(room.completedTickets, 'completed ticket count', room), wholeMetric(room.missed, 'missed count', room), experiment, turn.playerId, turn.stageId); }
function saveFirstSuccessfulServe(experiment, player, stage, at = Date.now()) { statements.setFirstServe.run(iso(at), experiment, player.id, stage); }

function saveAgentEvent(event) {
  statements.insertEvent.run(event.experimentId, event.agentId, event.brand, event.at, event.kind, JSON.stringify(event.data));
}

function saveKnowledge(experiment, agentId, kind, payload) {
  statements.insertKnowledge.run(experiment, agentId || null, kind, iso(), JSON.stringify(payload));
}

function saveTicketEvent(experiment, player, stage, ticket, eventKind, reason = null, at = Date.now()) {
  statements.insertTicketEvent.run(experiment, turnId(experiment, player?.id, stage), player?.id || null, stage, ticket.id, ticket.name, eventKind, iso(at), reason);
}

function saveNotepadRevision(experiment, player, stage, notepad) {
  statements.insertNotepadRevision.run(experiment, turnId(experiment, player.id, stage), player.id, stage, notepad.revision, notepad.text, iso(notepad.updatedAt));
}

function saveMacroRevision(experiment, player, stage, macro, eventKind, at = Date.now()) {
  statements.insertMacroRevision.run(experiment, turnId(experiment, player.id, stage), player.id, stage, macro.id, macro.name, macro.shortcut, JSON.stringify(macro.sequence), eventKind, iso(at));
}

function startMacroRun(experiment, player, stage, macro, at = Date.now()) {
  return statements.insertMacroRun.run(experiment, turnId(experiment, player.id, stage), player.id, stage, macro.id, macro.name, macro.shortcut, iso(at)).lastInsertRowid;
}

function finishMacroRun(id, blocked, at = Date.now()) { statements.finishMacroRun.run(iso(at), blocked ? 1 : 0, id); }
function saveMacroRecording(experiment, player, stage, macro, recordingKind = 'create', at = Date.now()) {
  const contract = macro.contract || {};
  statements.insertMacroRecording.run(experiment, turnId(experiment, player.id, stage), player.id, stage, macro.id, macro.name, macro.shortcut, JSON.stringify(macro.sequence), JSON.stringify(contract.start || {}), JSON.stringify(contract.expected || {}), recordingKind, iso(at));
}
function saveReactTrailEntry(experiment, player, stage, summary, recordedAt) {
  statements.insertReactTrailEntry.run(experiment, turnId(experiment, player.id, stage), player.id, stage, recordedAt || iso(), summary);
}
function saveAgentConfiguration(experiment, player, configuration) {
  statements.upsertAgentConfiguration.run(experiment, player.id, configuration.provider, configuration.model, configuration.temperature, configuration.promptVersion, iso());
}

function createAgentLives(experiment, schedule, gameType) {
  schedule.forEach((life, index) => statements.insertAgentLife.run(experiment, index + 1, life.playerId, gameType));
}
function createAgentLife(experiment, lifeNumber, playerId, gameType) {
  statements.insertAgentLife.run(experiment, lifeNumber, playerId, gameType);
}
function activateAgentLife(experiment, lifeNumber, workEndsAt, endsAt) {
  statements.activateAgentLife.run(iso(), iso(workEndsAt), iso(endsAt), experiment, lifeNumber);
}
function agentLifeId(experiment, lifeNumber) { return statements.findAgentLife.get(experiment, lifeNumber)?.id || null; }
function startStageAttempt(experiment, lifeNumber, stage, at = Date.now()) {
  const lifeId = agentLifeId(experiment, lifeNumber);
  if (lifeId) statements.insertStageAttempt.run(lifeId, stage, iso(at), 'active');
}
function endStageAttempt(experiment, lifeNumber, stage, status, qualifiedTicketNames = [], at = Date.now()) {
  const lifeId = agentLifeId(experiment, lifeNumber);
  if (!lifeId) return;
  const stageRecord = db.prepare('SELECT started_at FROM stage_attempts WHERE life_id = ? AND stage = ? AND ended_at IS NULL').get(lifeId, stage);
  const result = statements.endStageAttempt.run(iso(at), status, JSON.stringify(qualifiedTicketNames), lifeId, stage);
  if (!result.changes) return;
  const startedAt = Date.parse(stageRecord?.started_at || '');
  const elapsedSeconds = Number.isFinite(startedAt) ? Math.max(0, Math.floor((at - startedAt) / 1000)) : 0;
  const duration = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`;
  const summary = statements.findAgentLifeSummary.get(experiment, lifeNumber);
  let times = [];
  try { times = JSON.parse(summary?.stage_times_json || '[]'); } catch { times = []; }
  if (!Array.isArray(times)) times = [];
  times.push(duration);
  statements.updateAgentLifeStageSummary.run(status === 'qualified' ? 1 : 0, stage, JSON.stringify(times), experiment, lifeNumber);
}
function endAgentLife(experiment, lifeNumber, reason, highestStage, at = Date.now()) {
  statements.endAgentLife.run(iso(at), reason, highestStage, experiment, lifeNumber);
}
function addLifecycleFailedServe(experiment, lifeNumber) { statements.addAgentLifeFailedServe.run(experiment, lifeNumber); }
function addLifecycleMacroInvocation(experiment, lifeNumber) { statements.addAgentLifeMacroInvocation.run(experiment, lifeNumber); }
function addLifecycleTicketScore(experiment, lifeNumber, points) {
  const amount = Number.isFinite(points) ? Math.trunc(points) : 0;
  if (!amount) return;
  statements.addExperimentCumulativeScore.run(amount, experiment);
  statements.addAgentLifeScore.run(amount, experiment, lifeNumber);
}
function appendLifecycleReactTrail(experiment, lifeNumber, stage, timestamp, summary) {
  const record = statements.findAgentLifeSummary.get(experiment, lifeNumber);
  if (!record || !summary) return;
  const heading = `## Stage ${stage}`;
  const prefix = record.react_trail_text.includes(heading) ? '' : `${record.react_trail_text ? '\n\n' : ''}${heading}\n`;
  statements.updateAgentLifeReactTrail.run(`${record.react_trail_text}${prefix}${timestamp} ${summary}\n`, experiment, lifeNumber);
}

function lifecycleReportData(experiment) {
  const experimentRow = db.prepare(`
    SELECT experiment_id, room_id, environment, study_mode, handover_style, status,
      created_at, finalised_at, cumulative_ticket_score
    FROM experiments WHERE experiment_id = ?
  `).get(experiment);
  const lives = db.prepare(`
    SELECT al.life_number, al.agent_id, a.brand, al.game_type, al.starts_at,
      al.work_ends_at, al.ends_at, al.end_reason, al.highest_stage,
      al.stages_completed, al.stage_times_json, al.failed_serves,
      al.macro_invocations, al.cumulative_ticket_score, al.react_trail_text
    FROM agent_lives al
    LEFT JOIN agents a ON a.experiment_id = al.experiment_id AND a.agent_id = al.agent_id
    WHERE al.experiment_id = ?
    ORDER BY al.life_number
  `).all(experiment);
  const stageAttempts = db.prepare(`
    SELECT al.life_number, al.agent_id, a.brand, sa.stage, sa.started_at,
      sa.ended_at, sa.status, sa.qualified_ticket_names_json
    FROM stage_attempts sa
    JOIN agent_lives al ON al.id = sa.life_id
    LEFT JOIN agents a ON a.experiment_id = al.experiment_id AND a.agent_id = al.agent_id
    WHERE al.experiment_id = ?
    ORDER BY al.life_number, sa.started_at, sa.stage
  `).all(experiment);
  const ticketEvents = db.prepare(`
    SELECT agent_id, stage, ticket_name, event_kind, occurred_at, reason
    FROM ticket_events WHERE experiment_id = ? ORDER BY occurred_at
  `).all(experiment);
  const macroRuns = db.prepare(`
    SELECT agent_id, stage, macro_name, shortcut, used_at, ended_at, blocked
    FROM macro_runs WHERE experiment_id = ? ORDER BY used_at
  `).all(experiment);
  const macroRevisions = db.prepare(`
    SELECT agent_id, stage, macro_id, macro_name, shortcut, sequence_json, event_kind, finalised_at
    FROM macro_revisions WHERE experiment_id = ? ORDER BY finalised_at
  `).all(experiment);
  const notepadRevisions = db.prepare(`
    SELECT id, agent_id, stage, revision, text, saved_at
    FROM notepad_revisions WHERE experiment_id = ? ORDER BY saved_at
  `).all(experiment);
  return { experiment: experimentRow, lives, stageAttempts, ticketEvents, macroRuns, macroRevisions, notepadRevisions };
}

module.exports = { environment, filePath, createExperiment, saveTurns, saveRoom, saveTurnStatus, activateTurn, endTurn, saveFirstSuccessfulServe, saveAgentEvent, saveKnowledge, saveTicketEvent, saveNotepadRevision, saveMacroRevision, saveMacroRecording, startMacroRun, finishMacroRun, saveReactTrailEntry, saveAgentConfiguration, createAgentLives, createAgentLife, activateAgentLife, startStageAttempt, endStageAttempt, endAgentLife, addLifecycleFailedServe, addLifecycleMacroInvocation, addLifecycleTicketScore, appendLifecycleReactTrail, lifecycleReportData };
