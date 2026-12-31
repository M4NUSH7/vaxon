export * as LeanSql from "./sql.js"

// [SOT:schema:memory-db] tables of `.lean/memory.db`: facts are added and ended, never changed or deleted
export const MEMORY = `
CREATE TABLE facts (
  id          TEXT PRIMARY KEY,
  category    TEXT NOT NULL CHECK (category IN ('decision','progress','convention','preference','fact','lesson','reference')),
  text        TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 200),
  why         TEXT NOT NULL DEFAULT '' CHECK (length(why) <= 200),
  scope       TEXT NOT NULL CHECK (scope IN ('project','global')),
  trust       TEXT NOT NULL CHECK (trust IN ('user','check','script','writer')),
  session     TEXT NOT NULL,
  events      TEXT NOT NULL CHECK (json_valid(events) AND json_array_length(events) > 0),
  quote       TEXT NOT NULL CHECK (length(quote) > 0),
  files       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files)),
  tags        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
  git_commit  TEXT,
  valid_from  INTEGER NOT NULL,
  replaces    TEXT REFERENCES facts(id),
  decision_id TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  prev_hash   TEXT NOT NULL,
  hash        TEXT NOT NULL UNIQUE
) STRICT;

-- A fact is never changed. Ending one is a new row here.
CREATE TABLE fact_ends (
  fact_id     TEXT PRIMARY KEY REFERENCES facts(id),
  valid_to    INTEGER NOT NULL,
  replaced_by TEXT REFERENCES facts(id),
  reason      TEXT NOT NULL CHECK (reason IN ('replaced','expired','disproved'))
) STRICT;

-- What the writer proposed and the script refused, so its mistakes are visible.
CREATE TABLE rejected (
  id         TEXT PRIMARY KEY,
  text       TEXT NOT NULL,
  reason     TEXT NOT NULL CHECK (reason IN ('no_quote','too_long','secret','repeat','bad_category','no_source')),
  session    TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- How far the writer has read each session log.
CREATE TABLE writer_position (session TEXT PRIMARY KEY, last_seq INTEGER NOT NULL) STRICT;

CREATE VIEW current_facts AS
  SELECT f.* FROM facts f LEFT JOIN fact_ends e ON e.fact_id = f.id WHERE e.fact_id IS NULL;

CREATE VIRTUAL TABLE facts_search USING fts5(text, why, tags, files, content='facts');
CREATE TRIGGER facts_add AFTER INSERT ON facts BEGIN
  INSERT INTO facts_search(rowid, text, why, tags, files) VALUES (new.rowid, new.text, new.why, new.tags, new.files);
END;
CREATE TRIGGER facts_no_replace BEFORE INSERT ON facts WHEN EXISTS (SELECT 1 FROM facts WHERE id = new.id OR hash = new.hash)
BEGIN SELECT RAISE(ABORT, 'facts are never replaced in place'); END;
CREATE TRIGGER ends_no_replace BEFORE INSERT ON fact_ends WHEN EXISTS (SELECT 1 FROM fact_ends WHERE fact_id = new.fact_id)
BEGIN SELECT RAISE(ABORT, 'facts are never changed'); END;
CREATE TRIGGER facts_no_update BEFORE UPDATE ON facts BEGIN SELECT RAISE(ABORT, 'facts are never changed'); END;
CREATE TRIGGER facts_no_delete BEFORE DELETE ON facts BEGIN SELECT RAISE(ABORT, 'facts are never deleted'); END;
CREATE TRIGGER ends_no_update BEFORE UPDATE ON fact_ends BEGIN SELECT RAISE(ABORT, 'facts are never changed'); END;
CREATE TRIGGER ends_no_delete BEFORE DELETE ON fact_ends BEGIN SELECT RAISE(ABORT, 'facts are never deleted'); END;
`

// [SOT:schema:memory-chain-state] one row: how many facts there are and the last checksum, so a missing newest fact shows; `owner` is the id of the folder, or empty
export const CHAIN_STATE = `
CREATE TABLE IF NOT EXISTS chain_state (
  one       INTEGER PRIMARY KEY CHECK (one = 1),
  facts     INTEGER NOT NULL CHECK (facts >= 0),
  last_hash TEXT NOT NULL,
  owner     TEXT NOT NULL DEFAULT ''
) STRICT;
`

// Only where the column is missing.
export const CHAIN_STATE_OWNER = `ALTER TABLE chain_state ADD COLUMN owner TEXT NOT NULL DEFAULT ''`

// Only for a new file or one of version 1: later a missing row means that somebody removed it.
export const CHAIN_STATE_FILL = `
INSERT INTO chain_state (one, facts, last_hash)
  SELECT 1, count(*), coalesce((SELECT hash FROM facts ORDER BY rowid DESC LIMIT 1), '') FROM facts;
`

// [SOT:schema:index-db] tables of `.lean/index.db`; it can be rebuilt from the session files at any time
export const INDEX = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, file TEXT NOT NULL, title TEXT NOT NULL, started_at INTEGER NOT NULL, duration_ms INTEGER,
  branch TEXT, git_commit TEXT, config_hash TEXT NOT NULL, harness TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0, list_usd REAL NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0,
  agents INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, timeouts INTEGER NOT NULL DEFAULT 0,
  receipt TEXT CHECK (receipt IN ('PROVEN','CHECKED','UNPROVEN'))
) STRICT;

CREATE TABLE attempts (
  id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id), task INTEGER NOT NULL, attempt INTEGER NOT NULL,
  agent TEXT NOT NULL, parent TEXT, task_kind TEXT NOT NULL, risk TEXT NOT NULL CHECK (risk IN ('normal','high')),
  model TEXT NOT NULL, effort TEXT, picked_by TEXT NOT NULL CHECK (picked_by IN ('user','agent_file','fixed','risk','router','escalation')),
  tokens_in INTEGER, tokens_cached INTEGER, tokens_out INTEGER, cost_usd REAL, list_usd REAL,
  started_at INTEGER NOT NULL, ended_at INTEGER, verdict TEXT CHECK (verdict IN ('PROVEN','CHECKED','UNPROVEN')),
  failure TEXT CHECK (failure IN ('model','tool','timeout','limit','provider','setup','interrupted')), features TEXT NOT NULL
) STRICT;

CREATE TABLE decisions (
  id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id), attempt TEXT, point TEXT NOT NULL,
  question_set TEXT NOT NULL, input_hash TEXT NOT NULL, chosen TEXT NOT NULL, weight REAL, answered_by TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('decision','strong','rule','replay')), took_ms INTEGER NOT NULL, cost_usd REAL NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'open' CHECK (outcome IN ('right','wrong','open')), outcome_why TEXT, options TEXT NOT NULL
) STRICT;
CREATE INDEX decisions_by_input ON decisions(input_hash);
`

// [SOT:schema:history-db] `lean.db` in the data folder: results per model and kind of task of all projects, without task text
export const HISTORY = `
CREATE TABLE results (
  id TEXT PRIMARY KEY, task_kind TEXT NOT NULL, risk TEXT NOT NULL CHECK (risk IN ('normal','high')),
  model TEXT NOT NULL, effort TEXT, has_check INTEGER NOT NULL CHECK (has_check IN (0,1)),
  verdict TEXT CHECK (verdict IN ('PROVEN','CHECKED','UNPROVEN')),
  failure TEXT CHECK (failure IN ('model','tool','timeout','limit','provider','setup','interrupted')),
  cost_usd REAL, list_usd REAL, ended_at INTEGER NOT NULL
) STRICT;
CREATE INDEX results_by_model ON results(model, effort, task_kind);
`
