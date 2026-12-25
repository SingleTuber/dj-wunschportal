import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { createConnection } from "node:net";
import { spawnSync } from "node:child_process";

function reject(): never { throw new Error("Unsafe production filesystem or concurrent Core start."); }
function absent(path: string) {
  try { return lstatSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}
function same(a: NonNullable<ReturnType<typeof lstatSync>>, b: NonNullable<ReturnType<typeof lstatSync>>) {
  return a.dev === b.dev && a.ino === b.ino;
}
export function checkDirectory(path: string, uid: number, gid: number, mode: number) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid || stat.gid !== gid ||
      (stat.mode & 0o7777) !== mode || realpathSync(path) !== path) reject();
}
function checkRegular(path: string, uid: number, gid: number) {
  const stat = absent(path);
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.gid !== gid ||
      (stat.mode & 0o7777) !== 0o600)) reject();
  return stat;
}
export function checkDatabaseFile(path: string, uid: number, gid: number) {
  checkDirectory(dirname(path), uid, gid, 0o700);
  accessSync(dirname(path), constants.R_OK | constants.W_OK | constants.X_OK);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (checkRegular(path + suffix, uid, gid)) accessSync(path + suffix, constants.R_OK | constants.W_OK);
  }
}

// Linux flock locks an open file description, not the child process that acquired it.
// The Core opens the verified file without following symlinks, passes its FD to flock,
// and keeps that same open description for its entire lifetime.
export function acquireCoreLock(path: string, uid: number, gid: number): number {
  checkDirectory(dirname(path), uid, gid, 0o700);
  checkRegular(path, uid, gid);
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    const named = checkRegular(path, uid, gid);
    if (!named || !same(stat, named) || !stat.isFile() || stat.nlink !== 1) reject();
    const lock = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd], timeout: 5000
    });
    if (lock.error || lock.status !== 0) reject();
    // Check the inode again after acquiring the lock; never unlink the lock file.
    const after = checkRegular(path, uid, gid);
    if (!after || !same(stat, after)) reject();
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
function ownedSocket(path: string, uid: number, gid: number, modes: readonly number[]) {
  const stat = absent(path);
  if (stat && (!stat.isSocket() || stat.uid !== uid || stat.gid !== gid || !modes.includes(stat.mode & 0o7777))) reject();
  return stat;
}
function probeSocket(path: string): Promise<"active" | "stale" | "unknown"> {
  return new Promise(resolve => {
    const socket = createConnection({ path });
    let settled = false;
    const finish = (result: "active" | "stale" | "unknown") => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(800, () => finish("unknown"));
    socket.once("connect", () => finish("active"));
    socket.once("error", (e: NodeJS.ErrnoException) => finish(e.code === "ECONNREFUSED" ? "stale" : "unknown"));
  });
}
// Caller must hold the lifetime Core lock before invoking this function.
export async function prepareSocket(path: string, uid: number, group: number) {
  checkDirectory(dirname(path), uid, group, 0o2750);
  // 0700 is the restrictive intermediate mode after listen, before the final chmod.
  const before = ownedSocket(path, uid, group, [0o660, 0o700]);
  if (!before) return;
  if (await probeSocket(path) !== "stale") reject();
  const after = ownedSocket(path, uid, group, [0o660, 0o700]);
  if (!after || !same(before, after)) reject();
  unlinkSync(path);
}
export function finishSocket(path: string, uid: number, group: number) {
  const stat = ownedSocket(path, uid, group, [0o700, 0o660]);
  if (!stat) reject();
  chmodSync(path, 0o660);
  const after = ownedSocket(path, uid, group, [0o660]);
  if (!after || !same(stat, after)) reject();
}
