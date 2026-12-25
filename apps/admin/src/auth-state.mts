import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { headerValues } from "../../shared/request-guard.mjs";
import { normalizeIP } from "../../shared/runtime-config.mjs";
import { accountName, canonicalToken, passwordValid, type AccountVerifier, type Principal } from "./auth-credentials.mjs";

const minute = 60_000;
const policy = Object.freeze({
  challengeTtl: 10 * minute, challenges: 64,
  idle: 60 * minute, absolute: 8 * 60 * minute, sessions: 16, perAccount: 4,
  streams: 8, perSessionStreams: 2, sweep: 15_000,
  attemptWindow: 5 * minute, attempts: 10, perKey: 5
});
type Clock = () => number;
const token = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value, "ascii").digest("hex");
function equal(a: string, b: unknown): boolean {
  return canonicalToken(b) && timingSafeEqual(Buffer.from(a, "base64url"), Buffer.from(b, "base64url"));
}
export const adminCookies = Object.freeze({ session: "__Host-mwp_admin", login: "__Host-mwp_login" });
export function readAdminCookie(rawHeaders: readonly string[], name: string): string | undefined {
  const values: string[] = [];
  for (const header of headerValues(rawHeaders, "cookie")) {
    for (const part of header.split(";")) {
      const field = part.trim();
      const eq = field.indexOf("=");
      // Only accept exact cookie names and canonical values; malformed or duplicate named
      // fields are not treated as an authenticated cookie.
      if ((eq < 0 ? field : field.slice(0, eq).trim()) === name) values.push(eq < 0 || field.slice(0, eq) !== name ? "" : field.slice(eq + 1));
    }
  }
  return values.length === 1 && canonicalToken(values[0]) ? values[0] : undefined;
}
export function adminCookie(name: keyof typeof adminCookies, value: string | null): string {
  if (value !== null && !canonicalToken(value)) throw new Error("Invalid admin cookie.");
  const maxAge = value === null ? "; Max-Age=0" : name === "login" ? "; Max-Age=600" : "";
  return adminCookies[name] + "=" + (value ?? "") + "; Path=/; Secure; HttpOnly; SameSite=Strict" + maxAge;
}
export function validCsrf(expected: string, form: URLSearchParams): boolean {
  const values = form.getAll("csrf");
  return values.length === 1 && canonicalToken(expected) && equal(expected, values[0]);
}
type Challenge = { csrf: string; expires: number };
export class ChallengeStore {
  #entries = new Map<string, Challenge>();
  constructor(private readonly clock: Clock = () => performance.now()) {}
  sweep() {
    const now = this.clock();
    for (const [key, record] of this.#entries) if (now >= record.expires) this.#entries.delete(key);
  }
  issue(previous?: string): { cookie: string; csrf: string } | undefined {
    this.sweep();
    if (canonicalToken(previous)) this.#entries.delete(digest(previous));
    if (this.#entries.size >= policy.challenges) return undefined;
    const cookie = token(), csrf = token();
    this.#entries.set(digest(cookie), { csrf, expires: this.clock() + policy.challengeTtl });
    return { cookie, csrf };
  }
  consume(cookie: unknown, form: URLSearchParams): boolean {
    this.sweep();
    if (!canonicalToken(cookie)) return false;
    const key = digest(cookie), entry = this.#entries.get(key);
    // A recognized challenge is single-use even for an incorrect form token.
    this.#entries.delete(key);
    return !!entry && validCsrf(entry.csrf, form);
  }
  clear() { this.#entries.clear(); }
}
type Session = { principal: Principal; csrf: string; created: number; last: number; streams: Set<() => void> };
export type SessionView = Readonly<{ principal: Principal; csrf: string }>;
export class SessionStore {
  #entries = new Map<string, Session>();
  #timer: NodeJS.Timeout;
  #closed = false;
  constructor(private readonly clock: Clock = () => performance.now()) {
    this.#timer = setInterval(() => this.sweep(), policy.sweep);
    this.#timer.unref();
  }
  #revoke(key: string) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    const streams = [...entry.streams];
    entry.streams.clear();
    for (const close of streams) { try { close(); } catch { /* revoke every remaining stream */ } }
  }
  sweep() {
    const now = this.clock();
    for (const [key, entry] of this.#entries)
      if (now - entry.created >= policy.absolute || now - entry.last >= policy.idle) this.#revoke(key);
  }
  #get(cookie: unknown): Session | undefined {
    this.sweep();
    return canonicalToken(cookie) ? this.#entries.get(digest(cookie)) : undefined;
  }
  issue(principal: Principal, previous?: string): string | undefined {
    if (this.#closed || principal.role !== "DJ_OPERATOR") return undefined;
    this.sweep();
    const old = canonicalToken(previous) ? digest(previous) : undefined;
    let total = 0, perAccount = 0;
    for (const [key, entry] of this.#entries) {
      if (key === old) continue;
      total++;
      if (entry.principal.id === principal.id) perAccount++;
    }
    if (total >= policy.sessions || perAccount >= policy.perAccount) return undefined;
    if (old) this.#revoke(old);
    const cookie = token(), now = this.clock();
    this.#entries.set(digest(cookie), { principal: Object.freeze({ ...principal }), csrf: token(),
      created: now, last: now, streams: new Set() });
    return cookie;
  }
  lookup(cookie: unknown, consciousActivity = false): SessionView | undefined {
    const entry = this.#get(cookie);
    if (!entry) return undefined;
    if (consciousActivity) entry.last = this.clock();
    return Object.freeze({ principal: entry.principal, csrf: entry.csrf });
  }
  revoke(cookie: unknown) {
    if (canonicalToken(cookie)) this.#revoke(digest(cookie));
  }
  bindStream(cookie: unknown, close: () => void): (() => void) | undefined {
    const entry = this.#get(cookie);
    if (!entry || entry.streams.size >= policy.perSessionStreams || entry.streams.has(close)) return undefined;
    let count = 0;
    for (const other of this.#entries.values()) count += other.streams.size;
    if (count >= policy.streams) return undefined;
    entry.streams.add(close);
    return () => { entry.streams.delete(close); };
  }
  close() {
    this.#closed = true;
    clearInterval(this.#timer);
    for (const key of this.#entries.keys()) this.#revoke(key);
  }
}
type Attempt = { at: number; nameKey: string; sourceKey: string };
export type LoginResult =
  | { status: "accepted"; principal: Principal }
  | { status: "denied" }
  | { status: "limited" | "busy"; retryAfter: number };
export class LoginGate {
  #attempts: Attempt[] = [];
  #key = randomBytes(32);
  #busy = false;
  constructor(private readonly verifier: AccountVerifier, private readonly clock: Clock = () => performance.now()) {}
  #privateKey(value: string) { return createHmac("sha256", this.#key).update(value).digest("hex"); }
  // The caller must pass the already validated client IP and consume the login challenge first.
  async verify(name: string, password: string, client: string): Promise<LoginResult> {
    const source = normalizeIP(client);
    if (!source || !accountName.test(name) || !passwordValid(password)) return { status: "denied" };
    const now = this.clock();
    this.#attempts = this.#attempts.filter(row => now - row.at < policy.attemptWindow);
    const nameKey = this.#privateKey("account:" + name), sourceKey = this.#privateKey("ip:" + source);
    const accountAttempts = this.#attempts.filter(row => row.nameKey === nameKey);
    const sourceAttempts = this.#attempts.filter(row => row.sourceKey === sourceKey);
    const saturated = [this.#attempts.length >= policy.attempts ? this.#attempts : [],
      accountAttempts.length >= policy.perKey ? accountAttempts : [],
      sourceAttempts.length >= policy.perKey ? sourceAttempts : []];
    if (saturated.some(rows => rows.length > 0)) {
      const delay = Math.max(...saturated.map(rows => rows.length ? rows[0].at + policy.attemptWindow - now : 0));
      return { status: "limited", retryAfter: Math.max(1, Math.ceil(delay / 1000)) };
    }
    if (this.#busy) return { status: "busy", retryAfter: 1 };
    this.#busy = true;
    // Count each admitted attempt, including successes, against these conservative pilot budgets.
    this.#attempts.push({ at: now, nameKey, sourceKey });
    try {
      const principal = await this.verifier.verify(name, password);
      return principal ? { status: "accepted", principal } : { status: "denied" };
    } finally { this.#busy = false; }
  }
}
