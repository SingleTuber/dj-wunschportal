import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountVerifier, parseCredentials, passwordValid, loadCredentials } from "../dist/admin/src/auth-credentials.mjs";
import { adminCookies, adminCookie, readAdminCookie, validCsrf, ChallengeStore, SessionStore, LoginGate } from "../dist/admin/src/auth-state.mjs";

const min = 60_000;
const syntheticPassword = "synthetic-only-Authtest-" + "ü";
const salt = randomBytes(16);
const hash = scryptSync(syntheticPassword, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 192 * 1024 * 1024 }).toString("base64url");
const account = { id: "dj-1", name: "test-dj", role: "DJ_OPERATOR", enabled: true, salt: salt.toString("base64url"), hash,
  kdf: { algorithm: "scrypt", N: 2 ** 17, r: 8, p: 1 } };
const document = (accounts = [account]) => JSON.stringify({ version: 1, accounts });
const fresh = () => randomBytes(32).toString("base64url");
const form = csrf => new URLSearchParams({ csrf });
const principal = id => ({ id, role: "DJ_OPERATOR" });
const invalid = /Invalid admin credential configuration/;
test("credential schema accepts only bounded, unambiguous canonical documents", () => {
  const list = parseCredentials(document() + "\n");
  assert.equal(list.length, 1);
  assert.equal(list[0].role, "DJ_OPERATOR");
  assert.ok(Object.isFrozen(list) && Object.isFrozen(list[0]));
  const bad = [
    "{}",
    JSON.stringify({version: 2, accounts: [account]}),
    document([]),
    document([account, { ...account, name: "two" }]),
    document([account, { ...account, id: "two" }]),
    document([account, ...Array.from({ length: 8 }, (_, i) => ({...account,id:"extra-"+i,name:"extra-"+i}))]),
    document([{ ...account, role: "ADMIN" }]),
    document([{ ...account, enabled: false }]),
    document([{ ...account, enabled: "true" }]),
    document([{ ...account, salt: "short" }]),
    document([{ ...account, hash: hash + "=" }]),
    document([{ ...account, kdf: { ...account.kdf, N: 4096 } }]),
    document([{ ...account, kdf: { ...account.kdf, maxmem: 1 } }]),
    document([{ ...account, password: syntheticPassword }]),
    document([{ ...account, name: "bad name" }]),
    document().replace('"version":1', '"version":1,"version":1'),
    document() + " ",
    " ".repeat(17000)
  ];
  for (const raw of bad) assert.throws(() => parseCredentials(raw), invalid);
});
test("local file loader rejects unsafe or missing credential paths without echoing content", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwp-auth-"));
  try {
    const file = join(dir, "test-credentials");
    writeFileSync(file, document(), { mode: 0o600 });
    assert.throws(() => loadCredentials(file), invalid);
    assert.throws(() => loadCredentials(join(dir, "missing")), invalid);
    assert.throws(() => loadCredentials(dir), invalid);
    if (process.platform !== "win32") {
      const link = join(dir, "link");
      symlinkSync(file, link);
      assert.throws(() => loadCredentials(link), invalid);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("password input is exact UTF-8 bounded in bytes and never truncated or normalized", () => {
  assert.ok(passwordValid("ü".repeat(128)));
  assert.equal(passwordValid("ü".repeat(129)), false);
  assert.equal(passwordValid(""), false);
  assert.equal(passwordValid("\ud800"), false);
  assert.ok(passwordValid(" a "));
});
test("production cookies are host-bound, strict and canonical; duplicates are denied", () => {
  const nonce = fresh();
  assert.equal(adminCookie("session", nonce), adminCookies.session + "=" + nonce + "; Path=/; Secure; HttpOnly; SameSite=Strict");
  assert.match(adminCookie("login", nonce), /Max-Age=600$/);
  for (const name of ["session", "login"]) {
    assert.equal(adminCookie(name, null), adminCookies[name] + "=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0");
    assert.throws(() => adminCookie(name, "bad"));
  }
  const key = adminCookies.session;
  assert.equal(readAdminCookie(["Cookie", "other=x; " + key + "=" + nonce], key), nonce);
  assert.equal(readAdminCookie(["Cookie", key + "=" + nonce + "; " + key + "=" + nonce], key), undefined);
  assert.equal(readAdminCookie(["Cookie", key + "=" + nonce, "cookie", key + "=" + nonce], key), undefined);
  assert.equal(readAdminCookie(["cookie", key + " =" + nonce], key), undefined);
  assert.equal(readAdminCookie(["cookie", key + '="' + nonce + '"'], key), undefined);
  assert.equal(readAdminCookie(["cookie", "__Host-mwp_guest=" + nonce], key), undefined);
  assert.equal(readAdminCookie(["cookie", key + "=" + nonce + "="], key), undefined);
});
test("CSRF requires one exact canonical token", () => {
  const value = fresh();
  assert.ok(validCsrf(value, form(value)));
  assert.equal(validCsrf(value, form(fresh())), false);
  assert.equal(validCsrf(value, new URLSearchParams()), false);
  assert.equal(validCsrf(value, new URLSearchParams([["csrf", value], ["csrf", value]])), false);
});
test("prelogin challenges expire, rotate and are consumed on any identified failed attempt", () => {
  let now = 0;
  const store = new ChallengeStore(() => now);
  const a = store.issue(), b = store.issue(a.cookie);
  assert.notEqual(a.cookie, b.cookie);
  assert.equal(store.consume(a.cookie, form(a.csrf)), false);
  assert.equal(store.consume(b.cookie, form(fresh())), false);
  assert.equal(store.consume(b.cookie, form(b.csrf)), false);
  const c = store.issue();
  assert.ok(store.consume(c.cookie, form(c.csrf)));
  assert.equal(store.consume(c.cookie, form(c.csrf)), false);
  const d = store.issue();
  now = 10 * min;
  assert.equal(store.consume(d.cookie, form(d.csrf)), false);
  for (let i = 0; i < 64; i++) assert.ok(store.issue());
  assert.equal(store.issue(), undefined);
  now += 10 * min;
  assert.ok(store.issue());
});
test("sessions rotate and bind CSRF; logout closes both streams and invalidates the token", t => {
  const store = new SessionStore();
  t.after(() => store.close());
  const a = store.issue(principal("dj"));
  const oldCsrf = store.lookup(a).csrf;
  let closed = 0;
  assert.ok(store.bindStream(a, () => closed++));
  const b = store.issue(principal("dj"), a);
  assert.notEqual(a, b);
  assert.equal(closed, 1);
  assert.equal(store.lookup(a), undefined);
  const session = store.lookup(b);
  assert.notEqual(session.csrf, oldCsrf);
  const detach = store.bindStream(b, () => closed++);
  assert.ok(detach);
  assert.ok(store.bindStream(b, () => closed++));
  assert.equal(store.bindStream(b, () => closed++), undefined);
  detach();
  assert.ok(store.bindStream(b, () => { closed++; throw new Error("test"); }));
  store.revoke(b);
  assert.equal(closed, 3);
  assert.equal(store.lookup(b), undefined);
  assert.equal(store.bindStream(b, () => {}), undefined);
});
test("automatic requests do not extend idle; conscious activity never extends absolute expiry", t => {
  let now = 0;
  const store = new SessionStore(() => now);
  t.after(() => store.close());
  const idle = store.issue(principal("dj"));
  let closed = 0;
  store.bindStream(idle, () => closed++);
  now = 59 * min;
  assert.ok(store.lookup(idle));
  now = 60 * min;
  store.sweep();
  assert.equal(closed, 1);
  assert.equal(store.lookup(idle), undefined);
  const start = now, absolute = store.issue(principal("dj"));
  for (let i = 1; i < 10; i++) {
    now = start + i * 50 * min;
    assert.ok(store.lookup(absolute, true));
  }
  now = start + 8 * 60 * min;
  assert.equal(store.lookup(absolute, true), undefined);
});
test("session and stream quotas are bounded globally and per account, and restart revokes all", t => {
  const store = new SessionStore();
  t.after(() => store.close());
  const sessions = [];
  for (let id = 0; id < 4; id++) {
    for (let i = 0; i < 4; i++) sessions.push(store.issue(principal("dj-" + id)));
    assert.equal(store.issue(principal("dj-" + id)), undefined);
  }
  assert.equal(store.issue(principal("extra")), undefined);
  let closed = 0;
  for (let i = 0; i < 8; i++) assert.ok(store.bindStream(sessions[i], () => closed++));
  assert.equal(store.bindStream(sessions[8], () => closed++), undefined);
  store.close();
  assert.equal(closed, 8);
  assert.equal(store.lookup(sessions[0]), undefined);
  assert.equal(store.issue(principal("dj")), undefined);
  const restarted = new SessionStore();
  t.after(() => restarted.close());
  assert.equal(restarted.lookup(sessions[0]), undefined);
});
test("login gate has no KDF queue and temporary per-name/source budgets incl. normalized IPs", async () => {
  let now = 0, release, calls = 0;
  const verifier = { verify: async () => { calls++; await new Promise(resolve => { release = resolve; }); } };
  const gate = new LoginGate(verifier, () => now);
  const first = gate.verify("test-dj", syntheticPassword, "::ffff:192.0.2.1");
  assert.equal((await gate.verify("test-dj", syntheticPassword, "192.0.2.1")).status, "busy");
  release();
  assert.equal((await first).status, "denied");
  for (let i = 0; i < 4; i++) {
    const p = gate.verify("test-dj", syntheticPassword, "192.0.2.1");
    release(); await p;
  }
  assert.deepEqual(await gate.verify("different", syntheticPassword, "192.0.2.1"), {status:"limited",retryAfter:300});
  assert.equal((await gate.verify("test-dj", syntheticPassword, "192.0.2.2")).status, "limited");
  assert.equal(calls, 5);
  now += 5 * min;
  const p = gate.verify("test-dj", syntheticPassword, "192.0.2.1");
  release(); await p;
  assert.equal(calls, 6);
});
test("global login budget stops rotating usernames and sources and admits after expiry", async () => {
  let now = 0;
  const gate = new LoginGate({ verify: async () => principal("dj") }, () => now);
  for (let i = 1; i <= 10; i++) assert.equal((await gate.verify("dj-"+i, syntheticPassword, "192.0.2."+i)).status,"accepted");
  assert.equal((await gate.verify("new", syntheticPassword, "198.51.100.1")).status, "limited");
  now = 5 * min;
  assert.equal((await gate.verify("new", syntheticPassword, "198.51.100.1")).status, "accepted");
  assert.equal((await gate.verify("new", syntheticPassword, "not-an-address")).status, "denied");
});
test("verification uses real scrypt for correct, incorrect, unknown and disabled accounts", async () => {
  const verifier = createAccountVerifier(parseCredentials(document([account, { ...account, id: "disabled", name: "disabled", enabled: false }])));
  const active = verifier.verify("test-dj", syntheticPassword);
  await assert.rejects(() => verifier.verify("test-dj", syntheticPassword), /busy/);
  assert.deepEqual(await active, principal("dj-1"));
  assert.equal(await verifier.verify("test-dj", syntheticPassword + "x"), undefined);
  assert.equal(await verifier.verify("unknown", syntheticPassword), undefined);
  assert.equal(await verifier.verify("disabled", syntheticPassword), undefined);
});
