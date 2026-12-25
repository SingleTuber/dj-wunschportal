#!/usr/bin/env node
// Offline operator tool. Run only a reviewed, root-owned build/checkout, never in the app container.
import { stdin, stderr } from "node:process";
import { provisionCredentialFile, provisionablePassword } from "./admin-credential-file.mjs";

function hidden(prompt) {
  if (!stdin.isTTY || !stderr.isTTY || typeof stdin.setRawMode !== "function" || stdin.isRaw) {
    return Promise.reject(new Error("Interactive terminal required."));
  }
  return new Promise((resolve, reject) => {
    const bytes = Buffer.alloc(256);
    let used = 0, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      stdin.off("data", data); stdin.off("end", abort); stdin.off("error", abort);
      process.off("SIGINT", abort); process.off("SIGTERM", abort); process.off("SIGHUP", abort);
      try { stdin.setRawMode(false); } finally { stdin.pause(); bytes.fill(0); stderr.write("\n"); }
      if (error) reject(error); else resolve(value);
    };
    const abort = () => finish(new Error("Credential input cancelled."));
    const data = chunk => {
      if (!Buffer.isBuffer(chunk)) return abort();
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];
        if (byte === 3 || byte === 4 || byte === 27) return abort();
        if (byte === 13 || byte === 10) {
          // Reject multiline paste, rather than accidentally consuming both prompts.
          if (i !== chunk.length - 1) return abort();
          let value;
          try { value = new TextDecoder("utf-8", { fatal:true, ignoreBOM:true }).decode(bytes.subarray(0, used)); }
          catch { return abort(); }
          return finish(undefined, value);
        }
        if (byte === 127 || byte === 8) {
          if (used) {
            do { used--; } while (used && (bytes[used] & 0xc0) === 0x80);
            bytes.fill(0, used);
          }
          continue;
        }
        if (byte < 32 || used === bytes.length) return abort();
        bytes[used++] = byte;
      }
    };
    try {
      stdin.setRawMode(true);
      stdin.on("data", data); stdin.once("end", abort); stdin.once("error", abort);
      process.once("SIGINT", abort); process.once("SIGTERM", abort); process.once("SIGHUP", abort);
      stderr.write(prompt);
      stdin.resume();
    } catch { abort(); }
  });
}
async function main() {
  const [action, path, id, name, ...extra] = process.argv.slice(2);
  if (!["create","add","rotate","disable"].includes(action) || !path || !id || extra.length ||
      ((action === "create" || action === "add") ? !name : name !== undefined) ||
      process.platform !== "linux" || process.getuid?.() !== 0 || !stdin.isTTY || !stderr.isTTY) {
    throw new Error("Refused.");
  }
  await provisionCredentialFile(path, action, id, name, async () => {
    const password = await hidden("Neues Passwort (mindestens 15 Zeichen, keine Anzeige): ");
    if (!provisionablePassword(password)) throw new Error("Refused.");
    const confirmation = await hidden("Passwort wiederholen: ");
    if (password !== confirmation) throw new Error("Refused.");
    return password;
  });
  stderr.write("Credential-Datei aktualisiert. Der Admin-Dienst muss kontrolliert neu erstellt werden, bevor die Änderung wirksam ist.\n");
}
try { await main(); }
catch {
  // Never emit paths, account names, credential content, stacks or passwords.
  stderr.write("Vorgang abgelehnt oder fehlgeschlagen. Keine automatische Wiederholung.\n"); process.exitCode = 1;
}
