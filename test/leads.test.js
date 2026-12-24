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

    t.resetQueryCount();

    const res = await t.request("/api/leads", {
      userId: 1,
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 50);

    assert.equal(
      t.getQueryCount(),
      2,
      "Expected only one authentication query and one leads query",
    );

    assert.equal(res.body[0].owner_name, "User 1");
    assert.equal(typeof res.body[0].notes_count, "number");
  } finally {
    await t.close();
  }
});

// Regression test for cross-team access to leads and notes.
test("manager cannot access leads belonging to another team", async () => {
  const t = await startTestServer();

  try {
    addUser(t.db, {
      id: 1,
      role: "manager",
      team: "sales",
    });

    addUser(t.db, {
      id: 2,
      role: "manager",
      team: "accounts",
    });

    addUser(t.db, {
      id: 3,
      role: "admin",
      team: "sales",
    });

    const insertLead = t.db.prepare(
      `INSERT INTO leads (name, email, message, team)
       VALUES (?, ?, ?, ?)`,
    );

    const salesLead = Number(
      insertLead.run("Sales Lead", "sales@test.com", "Sales enquiry", "sales")
        .lastInsertRowid,
    );

    const accountsLead = Number(
      insertLead.run(
        "Accounts Lead",
        "accounts@test.com",
        "Accounts enquiry",
        "accounts",
      ).lastInsertRowid,
    );

    // Sales manager should only see Sales leads.
    const list = await t.request("/api/leads", {
      userId: 1,
    });

    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].team, "sales");

    // Sales manager can access their own team's lead.
    const salesDetail = await t.request(`/api/leads/${salesLead}`, {
      userId: 1,
    });

    assert.equal(salesDetail.status, 200);

    // Sales manager cannot view an Accounts lead.
    const accountsDetail = await t.request(`/api/leads/${accountsLead}`, {
      userId: 1,
    });

    assert.equal(accountsDetail.status, 404);

    // Sales manager cannot add a note to an Accounts lead.
    const noteResponse = await t.request(`/api/leads/${accountsLead}/notes`, {
      method: "POST",
      userId: 1,
      body: {
        text: "Unauthorized note",
      },
    });

    assert.equal(noteResponse.status, 404);

    // Confirm no unauthorized note was inserted.
    const noteCount = t.db
      .prepare("SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?")
      .get(accountsLead);

    assert.equal(noteCount.count, 0);

    // Admin can see leads from both teams.
    const adminList = await t.request("/api/leads", {
      userId: 3,
    });

    assert.equal(adminList.status, 200);
    assert.equal(adminList.body.length, 2);
  } finally {
    await t.close();
  }
});

// Regression test for duplicate form submissions.
test("duplicate submissions create only one lead and send only one thank-you email", async () => {
  const t = await startTestServer();

  try {
    const submissionId = "test-submission-123";

    const body = {
      name: "Duplicate Test",
      email: "duplicate@test.com",
      message: "Need information",
      team: "sales",
      submission_id: submissionId,
    };

    // Simulate two simultaneous requests from a slow connection.
    const [first, second] = await Promise.all([
      t.request("/api/leads", {
        method: "POST",
        body,
      }),
      t.request("/api/leads", {
        method: "POST",
        body,
      }),
    ]);

    // One request creates the lead; the other gets the existing lead.
    assert.deepEqual([first.status, second.status].sort(), [200, 201]);

    // Both responses must refer to the same lead.
    assert.equal(first.body.id, second.body.id);

    // Exactly one lead should exist.
    const leadCount = t.db
      .prepare("SELECT COUNT(*) AS count FROM leads WHERE submission_id = ?")
      .get(submissionId);

    assert.equal(leadCount.count, 1);

    // Exactly one thank-you email should exist.
    const emailCount = t.db
      .prepare("SELECT COUNT(*) AS count FROM outbox WHERE to_addr = ?")
      .get("duplicate@test.com");

    assert.equal(emailCount.count, 1);
  } finally {
    await t.close();
  }
});
