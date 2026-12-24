import express from "express";
import { createMailer } from "./lib/mailer.js";
import { leadScope } from "./lib/access.js";
import { runDigest } from "./lib/digest.js";

const TEAMS = ["sales", "accounts"];

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Returns today's complete calendar-day window in IST.
function getISTDayWindow(now = new Date()) {
  const ymd = new Date(now.getTime() + IST_OFFSET_MS)
    .toISOString()
    .slice(0, 10);

  return {
    start: new Date(`${ymd}T00:00:00.000+05:30`).toISOString(),
    end: new Date(`${ymd}T23:59:59.999+05:30`).toISOString(),
  };
}

export function createApp({
  db,
  mailer = createMailer(db),
  clock = () => new Date(),
} = {}) {
  const app = express();

  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get("x-user-id"));

    if (!id) return null;

    return db.prepare("SELECT * FROM users WHERE id = ?").get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);

    if (!user) {
      return res.status(401).json({ error: "Not signed in" });
    }

    req.user = user;
    next();
  }

  app.get("/api/health", (req, res) => {
    res.json({ ok: true });
  });

  app.get("/api/users", (req, res) => {
    res.json(
      db.prepare("SELECT id, name, role, team FROM users ORDER BY id").all(),
    );
  });

  // Public enquiry form.
  app.post("/api/leads", async (req, res) => {
    try {
      const { name, email, phone, message, team, submission_id } =
        req.body ?? {};

      if (
        typeof name !== "string" ||
        !name.trim() ||
        typeof email !== "string" ||
        !email.includes("@") ||
        typeof message !== "string" ||
        !message.trim()
      ) {
        return res.status(400).json({
          error: "Name, a valid email and a message are required",
        });
      }

      const leadTeam = TEAMS.includes(team) ? team : "sales";

      const submissionId =
        typeof submission_id === "string" && submission_id.trim()
          ? submission_id.trim()
          : null;

      // Insert first so the unique index prevents duplicate submissions.
      const result = db
        .prepare(
          `INSERT INTO leads
            (name, email, phone, message, team, submission_id)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL
           DO NOTHING`,
        )
        .run(
          name.trim(),
          email.trim(),
          phone ?? null,
          message.trim(),
          leadTeam,
          submissionId,
        );

      // Duplicate submission: return the existing lead without another email.
      if (result.changes === 0) {
        const existingLead = db
          .prepare("SELECT id FROM leads WHERE submission_id = ?")
          .get(submissionId);

        if (!existingLead) {
          return res.status(500).json({
            error: "Unable to find existing submission",
          });
        }

        return res.status(200).json({
          id: existingLead.id,
          duplicate: true,
        });
      }

      const leadId = Number(result.lastInsertRowid);

      // Send thank-you email only for a newly created lead.
      await mailer.send({
        to: email.trim(),
        subject: "Thanks for your enquiry",
        body: `Hi ${name.trim()}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
      });

      return res.status(201).json({
        id: leadId,
        duplicate: false,
      });
    } catch (error) {
      console.error("Create lead error:", error);

      return res.status(500).json({
        error: "Unable to create lead",
      });
    }
  });

  // Calculate today's leads directly from the shared database.
  app.get("/api/stats", (req, res) => {
    const { start, end } = getISTDayWindow(clock());

    const result = db
      .prepare(
        "SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?",
      )
      .get(start, end);

    res.json({
      leadsToday: result.count,
    });
  });

  // Fetch leads, owner names and note counts in one database query.
  app.get("/api/leads", requireUser, (req, res) => {
    const scope = leadScope(req.user);

    const leads = db
      .prepare(
        `SELECT
          leads.*,
          owners.name AS owner_name,
          (
            SELECT COUNT(*)
            FROM notes
            WHERE notes.lead_id = leads.id
          ) AS notes_count
        FROM leads
        LEFT JOIN users AS owners
          ON owners.id = leads.owner_id
        WHERE ${scope.where}
        ORDER BY leads.created_at DESC`,
      )
      .all(...scope.params);

    res.json(leads);
  });

  // Get a lead only if it is within the signed-in user's access scope.
  app.get("/api/leads/:id", requireUser, (req, res) => {
    const scope = leadScope(req.user);

    const lead = db
      .prepare(
        `SELECT *
         FROM leads
         WHERE id = ? AND (${scope.where})`,
      )
      .get(Number(req.params.id), ...scope.params);

    if (!lead) {
      return res.status(404).json({ error: "Lead not found" });
    }

    const notes = db
      .prepare(
        `SELECT
          notes.id,
          notes.content AS text,
          notes.created_at,
          users.name AS author
         FROM notes
         JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ?
         ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({
      ...lead,
      notes,
    });
  });

  // Add a note only if the lead is within the user's access scope.
  app.post("/api/leads/:id/notes", requireUser, (req, res) => {
    const text = req.body?.text?.trim();

    if (!text) {
      return res.status(400).json({ error: "Note text is required" });
    }

    const scope = leadScope(req.user);

    const lead = db
      .prepare(
        `SELECT id
         FROM leads
         WHERE id = ? AND (${scope.where})`,
      )
      .get(Number(req.params.id), ...scope.params);

    if (!lead) {
      return res.status(404).json({ error: "Lead not found" });
    }

    const result = db
      .prepare(
        "INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)",
      )
      .run(lead.id, req.user.id, text, text);

    res.status(201).json({
      id: Number(result.lastInsertRowid),
    });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post("/api/internal/digest", async (req, res) => {
    try {
      res.json(await runDigest(db, mailer, clock()));
    } catch (error) {
      console.error("Digest error:", error);

      res.status(500).json({
        error: "Unable to generate digest",
      });
    }
  });

  return app;
}
