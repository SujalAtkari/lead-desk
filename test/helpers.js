import { openDb, migrate } from "../server/db.js";
import { createApp } from "../server/app.js";
import { createMailer } from "../server/lib/mailer.js";

export async function startTestServer({
  clock,
  db = openDb(":memory:"),
  trackQueries = false,
} = {}) {
  migrate(db);

  let queryCount = 0;

  // Optional query counter for performance regression tests.
  const appDb = trackQueries
    ? new Proxy(db, {
        get(target, property) {
          if (property === "prepare") {
            return (...args) => {
              queryCount++;
              return target.prepare(...args);
            };
          }

          const value = Reflect.get(target, property);

          return typeof value === "function" ? value.bind(target) : value;
        },
      })
    : db;

  const app = createApp({
    db: appDb,
    mailer: createMailer(db, { delayMs: 5 }),
    clock,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { method = "GET", body, userId } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(userId ? { "x-user-id": String(userId) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    return {
      status: res.status,
      body: await res.json().catch(() => null),
    };
  }

  return {
    db,
    request,
    close: () => new Promise((resolve) => server.close(resolve)),
    resetQueryCount: () => {
      queryCount = 0;
    },
    getQueryCount: () => queryCount,
  };
}

export function addUser(db, { id, role, team }) {
  db.prepare(
    "INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)",
  ).run(id, `User ${id}`, `user${id}@test.example`, role, team);
}
