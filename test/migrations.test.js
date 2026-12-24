import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, migrate } from "../server/db.js";

test("migration 004 restores existing notes content and migration 005 prevents duplicate submissions", () => {
  const db = openDb(":memory:");

  try {
    // Simulate a database where migrations 001, 002 and 003
    // have already been applied.
    db.exec(`
      CREATE TABLE schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE notes (
        id INTEGER PRIMARY KEY,
        body TEXT NOT NULL,
        content TEXT
      );

      CREATE TABLE leads (
        id INTEGER PRIMARY KEY,
        submission_id TEXT
      );

      INSERT INTO schema_migrations (name, applied_at)
      VALUES
        ('001_init.sql', '2026-12-20T00:00:00.000Z'),
        ('002_notes.sql', '2026-12-20T00:00:00.000Z'),
        ('003_notes_content.sql', '2026-12-20T00:00:00.000Z');

      INSERT INTO notes (id, body, content)
      VALUES
        (1, 'Original customer note', NULL),
        (2, 'Another existing note', NULL),
        (3, 'Already migrated note', 'Existing content');
    `);

    const applied = migrate(db);

    assert.deepEqual(applied, [
      "004_backfill_note_content.sql",
      "005_unique_submission_id.sql",
    ]);

    // Verify migration 004 restored existing note content.
    const notes = db
      .prepare("SELECT id, body, content FROM notes ORDER BY id")
      .all();

    assert.equal(notes[0].content, "Original customer note");
    assert.equal(notes[1].content, "Another existing note");

    // Existing non-null content must not be overwritten.
    assert.equal(notes[2].content, "Existing content");

    // Verify migration 005 allows a new submission.
    db.prepare("INSERT INTO leads (submission_id) VALUES (?)").run(
      "submission-123",
    );

    // The same submission ID must not create another lead.
    assert.throws(() => {
      db.prepare("INSERT INTO leads (submission_id) VALUES (?)").run(
        "submission-123",
      );
    });

    // Different submission IDs should be allowed.
    db.prepare("INSERT INTO leads (submission_id) VALUES (?)").run(
      "submission-456",
    );

    // NULL submission IDs remain allowed for older API clients.
    db.prepare("INSERT INTO leads (submission_id) VALUES (NULL)").run();
  } finally {
    db.close();
  }
});
