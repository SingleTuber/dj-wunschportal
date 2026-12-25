import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const maxFileBytes = 16 * 1024;
const options = Object.freeze({ N: 2 ** 17, r: 8, p: 1, maxmem: 192 * 1024 * 1024 });
export const accountName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export type Account = Readonly<{ id: string; name: string; role: "DJ_OPERATOR"; enabled: boolean; salt: string; hash: string }>;
export type Principal = Readonly<{ id: string; role: "DJ_OPERATOR" }>;

function invalid(): never { throw new Error("Invalid admin credential configuration."); }
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}
export function canonicalToken(value: unknown, size = 32): value is string {
  if (typeof value !== "string" || value.length !== Math.ceil(size * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === size && decoded.toString("base64url") === value;
}
function saltValid(value: unknown): value is string {
  // 16..32 bytes, canonical base64url.
  return Array.from({ length: 17 }, (_, i) => i + 16).some(size => canonicalToken(value, size));
}
export function parseCredentials(input: string): readonly Account[] {
  try {
    if (Buffer.byteLength(input, "utf8") > maxFileBytes) invalid();
    const raw = input.endsWith("\n") ? input.slice(0, -1) : input;
    const parsed: unknown = JSON.parse(raw);
    // Canonical compact JSON from the future offline provisioner. Round-trip equality also
    // excludes duplicate keys, alternate escapes, extra whitespace and ambiguous representations.
    if (JSON.stringify(parsed) !== raw) invalid();
    const root = record(parsed, ["version", "accounts"]);
    if (root.version !== 1 || !Array.isArray(root.accounts) || root.accounts.length < 1 || root.accounts.length > 8) invalid();
    const ids = new Set<string>(), names = new Set<string>();
    const accounts: Account[] = [];
    for (const value of root.accounts) {
      const row = record(value, ["id", "name", "role", "enabled", "salt", "hash", "kdf"]);
      const kdf = record(row.kdf, ["algorithm", "N", "r", "p"]);
      const { id, name, role, enabled, salt, hash } = row;
      if (typeof id !== "string" || !accountName.test(id) || ids.has(id) ||
          typeof name !== "string" || !accountName.test(name) || names.has(name) ||
          role !== "DJ_OPERATOR" || typeof enabled !== "boolean" || !saltValid(salt) || !canonicalToken(hash) ||
          kdf.algorithm !== "scrypt" || kdf.N !== options.N || kdf.r !== options.r || kdf.p !== options.p) invalid();
      ids.add(id); names.add(name);
      accounts.push(Object.freeze({ id, name, role, enabled, salt, hash }));
    }
    if (!accounts.some(account => account.enabled)) invalid();
    return Object.freeze(accounts);
  } catch { return invalid(); }
}
// Only the Admin process may use this Linux-only loader. The mount/path and process
// identity are independently validated by the existing production preflight.
export function loadCredentials(path: string): readonly Account[] {
  let fd: number | undefined;
  try {
    if (process.platform !== "linux") invalid();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== 0 || stat.gid !== 10003 ||
        (stat.mode & 0o7777) !== 0o440 || stat.size < 1 || stat.size > maxFileBytes) invalid();
    const data = Buffer.alloc(maxFileBytes + 1);
    let count = 0;
    while (count < data.length) {
      const n = readSync(fd, data, count, data.length - count, null);
      if (n === 0) break;
      count += n;
    }
    const after = fstatSync(fd);
    if (count !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs) invalid();
    return parseCredentials(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, count)));
  } catch { return invalid(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function passwordValid(password: unknown): password is string {
  return typeof password === "string" && password.length > 0 && password.length <= 256 &&
    Buffer.byteLength(password, "utf8") <= 256 && Buffer.from(password, "utf8").toString("utf8") === password;
}
export async function deriveCredential(password: string, salt: Buffer): Promise<Buffer> {
  if (!passwordValid(password) || !Buffer.isBuffer(salt) || salt.length < 16 || salt.length > 32) throw new Error("Invalid KDF input.");
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, options, (error, key) => error ? reject(new Error("Admin verifier unavailable.")) : resolve(key));
  });
}
export interface AccountVerifier {
  verify(name: string, password: string): Promise<Principal | undefined>;
}
// No account names or passwords are logged or included in errors. Unknown and disabled
// accounts undergo the same asynchronous KDF and equal-length comparison.
export function createAccountVerifier(accounts: readonly Account[]): AccountVerifier {
  const dummySalt = randomBytes(16), dummyHash = randomBytes(32);
  let busy = false;
  return { async verify(name, password) {
    if (!passwordValid(password) || !accountName.test(name)) return undefined;
    if (busy) throw new Error("Admin verifier busy.");
    busy = true;
    try {
      const account = accounts.find(row => row.name === name && row.enabled);
      const key = await deriveCredential(password, account ? Buffer.from(account.salt, "base64url") : dummySalt);
      try {
        const match = timingSafeEqual(key, account ? Buffer.from(account.hash, "base64url") : dummyHash);
        return account && match ? Object.freeze({ id: account.id, role: account.role }) : undefined;
      } finally { key.fill(0); }
    } finally { busy = false; }
  } };
}
