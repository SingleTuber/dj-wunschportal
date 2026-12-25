import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { provisionCredentialFile } from "./admin-credential-file.mjs";
import { createAccountVerifier, loadCredentials } from "../dist/admin/src/auth-credentials.mjs";

function check(ok) { if (!ok) throw new Error("Synthetic credential preparation failed."); }
async function rejects(operation) {
  let failed = false;
  try { await operation(); } catch { failed = true; }
  check(failed);
}
try {
  const root = process.argv[2];
  check(process.platform === "linux" && process.getuid?.() === 0 && process.env.CI === "true" &&
    process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
    process.env.MWP_ALLOW_ISOLATED_DOCKER_TEST === "YES" &&
    /^\/var\/lib\/mwp-ci-[A-Za-z0-9]+$/.test(root ?? ""));
  const verifyDir = join(root, "verify-credentials");
  mkdirSync(verifyDir, { mode:0o700 });
  const test = join(verifyDir, "accounts");
  const password = () => randomBytes(32).toString("base64url");
  const first = password(), next = password(), other = password();
  await provisionCredentialFile(test, "create", "one", "one", async () => first);
  const old = statSync(test); check(old.uid === 0 && old.gid === 10003 && (old.mode & 0o7777) === 0o440 && old.nlink === 1);
  check((await createAccountVerifier(loadCredentials(test)).verify("one", first))?.id === "one");
  const original = readFileSync(test);
  await rejects(() => provisionCredentialFile(test, "create", "two", "two", async () => other));
  await rejects(() => provisionCredentialFile(test, "rotate", "one", undefined, async () => "too-short"));
  await rejects(() => provisionCredentialFile(test, "disable", "one", undefined, async () => { throw Error("not called"); }));
  check(original.equals(readFileSync(test)));
  const lock = test + ".lock";
  writeFileSync(lock, "", { mode:0o600, flag:"wx" });
  await rejects(() => provisionCredentialFile(test, "rotate", "one", undefined, async () => next));
  unlinkSync(lock);
  const symlink = join(verifyDir, "link");
  symlinkSync(test, symlink);
  await rejects(() => provisionCredentialFile(symlink, "rotate", "one", undefined, async () => next));
  await provisionCredentialFile(test, "rotate", "one", undefined, async () => next);
  check(statSync(test).ino !== old.ino);
  const rotated = createAccountVerifier(loadCredentials(test));
  check(!await rotated.verify("one", first));
  check((await rotated.verify("one", next))?.id === "one");
  await provisionCredentialFile(test, "add", "two", "two", async () => other);
  await provisionCredentialFile(test, "disable", "one", undefined, async () => { throw Error("not called"); });
  const final = createAccountVerifier(loadCredentials(test));
  check(!await final.verify("one", next));
  check((await final.verify("two", other))?.id === "two");
  const fixture = password();
  await provisionCredentialFile(join(root, "credentials"), "create", "synthetic-ci", "synthetic-ci", async () => fixture);
  writeFileSync(join(root, "synthetic-password"), fixture, { mode:0o600, flag:"wx" });
  console.log("MWP_CREDENTIAL_PROVISIONING=PASS");
} catch {
  // Avoid assertion diffs or error stacks containing synthetic credential material.
  console.error("MWP_CREDENTIAL_PROVISIONING=FAIL");
  process.exitCode = 1;
}
