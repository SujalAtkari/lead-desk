import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestServer, addUser } from "./helpers.js";

test("health check responds", async () => {
  const t = await startTestServer();
  const res = await t.request("/api/health");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test("enquiry form creates a lead and sends a thank-you email", async () => {
  const t = await startTestServer();
  const res = await t.request("/api/leads", {
    method: "POST",
    body: { name: "Test Person", email: "test@mail.example", message: "Hello" },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM leads").get().n, 1);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM outbox").get().n, 1);
  await t.close();
});

test("enquiry form rejects a missing email", async () => {
  const t = await startTestServer();
  const res = await t.request("/api/leads", {
    method: "POST",
    body: { name: "A", message: "Hi" },
  });
  assert.equal(res.status, 400);
  await t.close();
});

test("admin can list leads", async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: "admin", team: "sales" });
  await t.request("/api/leads", {
    method: "POST",
    body: { name: "A", email: "a@mail.example", message: "Hi" },
  });
  const res = await t.request("/api/leads", { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test("leads today counter is calculated from database across app instances", async () => {
  const fixedClock = () => new Date("2026-12-24T08:00:00.000Z");

  const t1 = await startTestServer({ clock: fixedClock });

  try {
    await t1.request("/api/leads", {
      method: "POST",
      body: {
        name: "Morning Lead",
        email: "morning@test.com",
        message: "Need information",
      },
    });

    // Make the lead timestamp deterministic for this test.
    t1.db
      .prepare("UPDATE leads SET created_at = ?")
      .run(fixedClock().toISOString());

    const firstStats = await t1.request("/api/stats");
    assert.equal(firstStats.body.leadsToday, 1);

    const sharedDb = t1.db;
    await t1.close();

    // Simulate a new serverless instance using the same database.
    const t2 = await startTestServer({ clock: fixedClock, db: sharedDb });

    try {
      const secondStats = await t2.request("/api/stats");
      assert.equal(secondStats.body.leadsToday, 1);
    } finally {
      await t2.close();
    }
  } finally {
    // Safe cleanup if an earlier assertion fails.
    await t1.close().catch(() => {});
  }
});
