import { randomBytes } from "node:crypto";
import { constants, closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync,
  openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { accountName, deriveCredential, loadCredentials, parseCredentials, passwordValid } from "../dist/admin/src/auth-credentials.mjs";

const owner = Object.freeze({ uid: 0, gid: 10003 });
function rejected() { throw new Error("Credential operation refused."); }
function validatePath(path, uid) {
  if (typeof path !== "string" || !isAbsolute(path) || path !== resolve(path) ||
      !/^[a-zA-Z0-9._-]{1,128}$/.test(basename(path)) || basename(path).startsWith(".")) rejected();
  const parent = dirname(path);
  // No symlink in the containing path; prevent unprivileged directory replacement.
  if (realpathSync(parent) !== parent) rejected();
  for (let cursor = parent;; cursor = dirname(cursor)) {
    const stat = lstatSync(cursor);
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022)) rejected();
    if (cursor === dirname(cursor)) break;
  }
  const stat = lstatSync(parent);
  if (parent === sep || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) rejected();
  return parent;
}
function statIfExists(path) {
  try { return lstatSync(path); } catch (error) { if (error?.code === "ENOENT") return undefined; throw error; }
}
function assertFile(stat, identity) {
  if (!stat?.isFile() || stat.uid !== identity.uid || stat.gid !== identity.gid || stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o440 || stat.size < 1 || stat.size > 16384) rejected();
}
function sameFile(x, y) {
  return x && y && x.dev === y.dev && x.ino === y.ino && x.size === y.size &&
    x.mtimeMs === y.mtimeMs && x.ctimeMs === y.ctimeMs;
}
export function serializeCredentials(accounts) {
  const raw = JSON.stringify({ version: 1, accounts: accounts.map(account => ({
    id:account.id, name:account.name, role:account.role, enabled:account.enabled,
    salt:account.salt, hash:account.hash, kdf:{ algorithm:"scrypt", N:131072, r:8, p:1 }
  })) }) + "\n";
  parseCredentials(raw);
  return raw;
}
export function provisionablePassword(value) {
  // At least 15 Unicode code points and at most 256 UTF-8 bytes; no normalization.
  // C0/C1 terminal controls are never accepted by the interactive tool.
  return passwordValid(value) && [...value].length >= 15 && !/[\x00-\x1f\x7f-\x9f]/u.test(value);
}
export async function changedAccounts(existing, action, id, name, password) {
  if (!accountName.test(id) || !["create", "add", "rotate", "disable"].includes(action)) rejected();
  const records = existing.map(account => ({ ...account }));
  const index = records.findIndex(account => account.id === id);
  if (action === "disable") {
    if (index < 0 || !records[index].enabled) rejected();
    records[index].enabled = false;
  } else {
    if (!provisionablePassword(password)) rejected();
    if (action === "rotate") {
      if (index < 0 || !records[index].enabled) rejected();
    } else if (index >= 0 || !accountName.test(name ?? "") || records.some(account => account.name === name) ||
        records.length >= 8 || (action === "create" && records.length !== 0) || (action === "add" && !records.length)) rejected();
    const salt = randomBytes(16), key = await deriveCredential(password, salt);
    try {
      const account = { id, name: action === "rotate" ? records[index].name : name, role:"DJ_OPERATOR",
        enabled:true, salt:salt.toString("base64url"), hash:key.toString("base64url") };
      if (action === "rotate") records[index] = account;
      else records.push(account);
    } finally { key.fill(0); }
  }
  return parseCredentials(serializeCredentials(records));
}
// The only on-disk writer. No identity overrides or non-root mode are exposed.
export async function provisionCredentialFile(path, action, id, name, getPassword) {
  if (process.platform !== "linux" || process.getuid?.() !== 0) rejected();
  const parent = validatePath(path, owner.uid);
  const lock = path + ".lock";
  let lockFd, tmpFd, tmp, dirFd;
  try {
    lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const before = statIfExists(path);
    if (action === "create") {
      if (before) rejected();
    } else assertFile(before, owner);
    // Load only after taking the exclusive lock; no untrusted credential file is accepted.
    const existing = before ? loadCredentials(path) : [];
    const password = action === "disable" ? undefined : await getPassword();
    const raw = serializeCredentials(await changedAccounts(existing, action, id, name, password));
    const after = statIfExists(path);
    if (before ? !sameFile(before, after) : !!after) rejected();
    dirFd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    // Unique private file in the same trusted directory; never expose plaintext passwords.
    const candidate = parent + "/.mwp-credential-" + randomBytes(16).toString("hex");
    tmpFd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    tmp = candidate;
    writeFileSync(tmpFd, raw, { encoding:"utf8" });
    fchownSync(tmpFd, owner.uid, owner.gid);
    fchmodSync(tmpFd, 0o440);
    fsyncSync(tmpFd);
    assertFile(fstatSync(tmpFd), owner);
    closeSync(tmpFd); tmpFd = undefined;
    if (before) renameSync(tmp, path);
    else { linkSync(tmp, path); unlinkSync(tmp); }
    tmp = undefined;
    fsyncSync(dirFd);
    // Positive validation through the exact runtime loader; no content is printed.
    assertFile(lstatSync(path), owner);
    loadCredentials(path);
  } finally {
    if (tmpFd !== undefined) closeSync(tmpFd);
    if (tmp !== undefined) { try { unlinkSync(tmp); } catch (e) { if (e?.code !== "ENOENT") throw e; } }
    if (dirFd !== undefined) closeSync(dirFd);
    if (lockFd !== undefined) { closeSync(lockFd); unlinkSync(lock); }
  }
}
