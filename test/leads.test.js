import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestServer, addUser } from "./helpers.js";

test("health check responds", async () => {
  const t = await startTestServer();

  try {
    const res = await t.request("/api/health");

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
  } finally {
    await t.close();
  }
});

test("enquiry form creates a lead and sends a thank-you email", async () => {
  const t = await startTestServer();

  try {
    const res = await t.request("/api/leads", {
      method: "POST",
      body: {
        name: "Test Person",
        email: "test@mail.example",
        message: "Hello",
      },
    });

    assert.equal(res.status, 201);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM leads").get().n, 1);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM outbox").get().n, 1);
  } finally {
    await t.close();
  }
});

test("enquiry form rejects a missing email", async () => {
  const t = await startTestServer();

  try {
    const res = await t.request("/api/leads", {
      method: "POST",
      body: {
        name: "A",
        message: "Hi",
      },
    });

    assert.equal(res.status, 400);
  } finally {
    await t.close();
  }
});

test("admin can list leads", async () => {
  const t = await startTestServer();

  try {
    addUser(t.db, { id: 1, role: "admin", team: "sales" });

    await t.request("/api/leads", {
      method: "POST",
      body: {
        name: "A",
        email: "a@mail.example",
        message: "Hi",
      },
    });

    const res = await t.request("/api/leads", { userId: 1 });

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 1);
  } finally {
    await t.close();
  }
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

    t1.db
      .prepare("UPDATE leads SET created_at = ?")
      .run(fixedClock().toISOString());

    const firstStats = await t1.request("/api/stats");

    assert.equal(firstStats.body.leadsToday, 1);

    const sharedDb = t1.db;
    await t1.close();

    const t2 = await startTestServer({
      clock: fixedClock,
      db: sharedDb,
    });

    try {
      const secondStats = await t2.request("/api/stats");

      assert.equal(secondStats.body.leadsToday, 1);
    } finally {
      await t2.close();
    }
  } finally {
    await t1.close().catch(() => {});
  }
});

// Regression test for the N+1 database query performance issue.
test("leads list uses a fixed number of database queries for many leads", async () => {
  const t = await startTestServer({ trackQueries: true });

  try {
    addUser(t.db, {
      id: 1,
      role: "admin",
      team: "sales",
    });

    // Insert 50 leads with owners.
    const insertLead = t.db.prepare(
      `INSERT INTO leads
        (name, email, message, team, owner_id)
       VALUES (?, ?, ?, ?, ?)`,
    );

    for (let i = 1; i <= 50; i++) {
      insertLead.run(
        `Lead ${i}`,
        `lead${i}@test.example`,
        `Message ${i}`,
        "sales",
        1,
      );
    }

    // Ignore database queries used for test setup.
    t.resetQueryCount();

    const res = await t.request("/api/leads", {
      userId: 1,
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 50);

    // One query loads the user and one query loads all leads.
    assert.equal(
      t.getQueryCount(),
      2,
      "Expected only one authentication query and one leads query",
    );

    // Confirm response still includes owner and notes count.
    assert.equal(res.body[0].owner_name, "User 1");
    assert.equal(typeof res.body[0].notes_count, "number");
  } finally {
    await t.close();
  }
});
