import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuth } from "../src/auth.ts";
import { createDatabase } from "../src/db/client.ts";
import { startApplication } from "./application.ts";
import { readSession, sessionValue } from "./session.ts";

const LOCAL = "http://localhost:4300";
const cookieOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");

async function assertAuthBasics(
  post: (p: string, body: unknown, cookie?: string, origin?: string) => Promise<Response>,
  email: string,
  password: string,
  name: string,
) {
  assert.equal((await post("sign-up/email", { name, email, password })).status, 200);
  assert.equal(
    (await post("sign-in/email", { email, password: "incorrect-password" })).status,
    401,
  );
  assert.equal(
    (await post("sign-in/email", { email, password }, "", "https://foreign.example")).status,
    403,
  );
  const signin = await post("sign-in/email", { email, password });
  assert.equal(signin.status, 200);
  const cookie = cookieOf(signin);
  assert.ok(cookie);
  return cookie;
}

test("production HTTP routing protects sessions and uses real authentication", async () => {
  const app = await startApplication();
  const { base } = app;
  const [email, otherEmail, password] = [
    `http-verification-${crypto.randomUUID()}@starter.test`,
    `http-other-${crypto.randomUUID()}@starter.test`,
    crypto.randomUUID(),
  ];
  const post = (p: string, body: unknown, cookie = "", origin = LOCAL) =>
    fetch(`${base}/api/auth/${p}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        origin,
        cookie,
        "x-forwarded-for": "192.0.2.1",
      },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const anon = await readSession(base);
    assert.equal(anon.status, 200);
    assert.equal(anon.headers.get("cache-control"), "no-store, no-transform");
    assert.equal(anon.headers.get("x-accel-buffering"), "no");
    assert.equal(await sessionValue(anon), null);
    assert.equal((await fetch(`${base}/api/session`, { redirect: "manual" })).status, 404);
    for (const bad of ["https://foreign.example", "http://127.0.0.1:4301"])
      assert.equal((await readSession(base, "", bad)).status, 403);
    const cookie = await assertAuthBasics(post, email, password, "HTTP verification");
    const sess = await readSession(base, cookie);
    assert.equal(sess.status, 200);
    assert.deepEqual(await sessionValue(sess), { name: "HTTP verification" });
    const other = await post("sign-up/email", { name: "Other", email: otherEmail, password });
    assert.equal(other.status, 200);
    const otherCookie = cookieOf(other);
    const obs = await Promise.all(
      [cookie, "", otherCookie, cookie, otherCookie, ""].map(async (c) =>
        sessionValue(await readSession(base, c)),
      ),
    );
    assert.deepEqual(obs, [
      { name: "HTTP verification" },
      null,
      { name: "Other" },
      { name: "HTTP verification" },
      { name: "Other" },
      null,
    ]);
    assert.equal(
      (await fetch(`${base}/api/unknown`, { headers: { cookie }, redirect: "manual" })).status,
      404,
    );
    assert.equal((await post("sign-out", {}, cookie)).status, 200);
    const ended = await readSession(base, cookie);
    assert.equal(ended.status, 200);
    assert.equal(await sessionValue(ended), null);
  } finally {
    await app.database.sql`DELETE FROM "user" WHERE email=${email} OR email=${otherEmail}`;
    await app.close();
    await app.close();
  }
});

test("PostgreSQL signup, protected session, invalid password and logout", async () => {
  const db = createDatabase();
  const secret = process.env.BETTER_AUTH_SECRET ?? "";
  const auth = createAuth(db, { secret, baseURL: LOCAL });
  const [email, password] = [
    `verification-${crypto.randomUUID()}@starter.test`,
    crypto.randomUUID(),
  ];
  const post = (p: string, body: unknown, cookie?: string, origin = LOCAL) =>
    auth.handler(
      new Request(`${LOCAL}/api/auth/${p}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "x-forwarded-for":
            origin === LOCAL || origin === "http://127.0.0.1:4300" ? "192.0.2.2" : "192.0.2.3",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  try {
    const cookie = await assertAuthBasics(post, email, password, "Verification");
    const rows =
      await db.sql`SELECT account.password FROM account JOIN "user" ON "user".id=account.user_id WHERE "user".email=${email}`;
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0]?.password, password);
    assert.equal(
      (await post("sign-in/email", { email, password }, undefined, "http://127.0.0.1:4300")).status,
      200,
    );
    assert.equal(
      (await post("sign-in/email", { email, password }, undefined, "http://127.0.0.1:4301")).status,
      403,
    );
    const pub = createAuth(db, { secret, baseURL: "https://app.example.test" });
    const pubRes = await pub.handler(
      new Request("https://app.example.test/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:4300",
          "x-forwarded-for": "192.0.2.4",
        },
        body: JSON.stringify({ email, password }),
      }),
    );
    assert.equal(pubRes.status, 403);
    assert.equal(
      (await auth.api.getSession({ headers: new Headers({ cookie }) }))?.user.email,
      email,
    );
    assert.equal(await auth.api.getSession({ headers: new Headers() }), null);
    assert.equal((await post("sign-out", {}, cookie)).status, 200);
    assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
  } finally {
    await db.sql`DELETE FROM "user" WHERE email=${email}`;
    await db.sql.end({ timeout: 5 });
  }
});
