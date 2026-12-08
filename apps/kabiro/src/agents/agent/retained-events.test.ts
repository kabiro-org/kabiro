// @ts-nocheck: exercises a plain JavaScript module shipped in the OpenCode server image.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateRetainedEvents } from "../../../../../deploy/opencode-server/retained-events.mjs";

const started = {
  sessionID: "ses_owned",
  assistantMessageID: "msg_owned",
  model: { id: "owned", providerID: "kabiro" },
  agent: "build",
};

function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "kabiro-retained-events-"));
  const path = join(dir, "opencode.db");
  const db = new Database(path);
  db.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT, seq INTEGER, created INTEGER, type TEXT, data TEXT); CREATE TABLE inbox (id TEXT PRIMARY KEY, payload TEXT)",
  );
  const ins = db.query("INSERT INTO event VALUES (?, ?, ?, ?, ?, ?)");
  ins.run("evt_owned", "ses_owned", 1, 123, "session.step.started.1", JSON.stringify(started));
  ins.run(
    "evt_ended",
    "ses_owned",
    2,
    456,
    "session.step.ended.1",
    '{"tokens":{"input":100,"output":20},"cost":0.5}',
  );
  db.query("INSERT INTO inbox VALUES (?, ?)").run("msg_queued", '{"text":"Retained input"}');
  const readAll = (d) => ({
    events: d.query("SELECT * FROM event ORDER BY seq").all(),
    inbox: d.query("SELECT * FROM inbox").all(),
  });
  const readBackup = (file) => {
    const b = new Database(file, { readonly: true });
    try {
      return readAll(b);
    } finally {
      b.close();
    }
  };
  try {
    run({ db, path, dir, readAll, readBackup });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("retained event migration preserves WAL history, backs up, rolls back on errors, and retries safely", () => {
  fixture(({ db, path, dir, readAll, readBackup }) => {
    const before = readAll(db);
    const res = migrateRetainedEvents(path);
    expect(res.migrated).toBe(1);
    expect(readBackup(res.backup)).toEqual(before);
    const after = readAll(db);
    expect(after.events).toEqual([
      { ...before.events[0], data: JSON.stringify({ ...started, started: 123 }) },
      before.events[1],
    ]);
    expect(after.inbox).toEqual(before.inbox);
    expect(migrateRetainedEvents(path)).toEqual({ migrated: 0 });
    expect(readdirSync(dir).filter((n) => n.includes("before-2.0.27"))).toHaveLength(1);
  });

  fixture(({ db, path, dir, readAll }) => {
    db.query("INSERT INTO event VALUES (?, ?, ?, ?, ?, ?)").run(
      "evt_invalid",
      "ses_other",
      3,
      789,
      "session.step.started.1",
      '{"sessionID":"wrong","assistantMessageID":"msg_other"}',
    );
    const before = readAll(db).events;
    expect(() => migrateRetainedEvents(path)).toThrow("migration refused");
    expect(readAll(db).events).toEqual(before);
    expect(readdirSync(dir).some((n) => n.includes("before-2.0.27"))).toBe(false);
  });

  fixture(({ db, path, dir, readAll, readBackup }) => {
    const before = readAll(db).events;
    db.exec(
      "CREATE TRIGGER owned_refuse BEFORE UPDATE ON event BEGIN SELECT RAISE(ABORT, 'owned refusal'); END",
    );
    expect(() => migrateRetainedEvents(path)).toThrow("owned refusal");
    expect(readAll(db).events).toEqual(before);
    const backupName = readdirSync(dir).find((n) => n.includes("before-2.0.27"));
    expect(readBackup(join(dir, backupName)).events).toEqual(before);
    db.exec("DROP TRIGGER owned_refuse");
    expect(migrateRetainedEvents(path).migrated).toBe(1);
    expect(migrateRetainedEvents(path)).toEqual({ migrated: 0 });
  });
});
