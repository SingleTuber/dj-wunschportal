import { TransportBudget } from "../../shared/transport-budget.mjs";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPortal } from "./portal.mjs";
import { coreHandler } from "./server.mjs";
import { assertIdentity, identities, loadCoreConfig } from "../../shared/runtime-config.mjs";
import type { Scope } from "../../shared/core-policy.mjs";
import { acquireCoreLock, checkDatabaseFile, prepareSocket, finishSocket } from "./production-files.mjs";

const config = loadCoreConfig();
if (config.mode === "production") {
  assertIdentity("core");
  process.umask(0o077);
  // Intentionally keep the FD open until process exit; no unlink or premature release.
  acquireCoreLock(config.lock, identities.core.uid, identities.core.gid);
  checkDatabaseFile(config.database, identities.core.uid, identities.core.gid);
  await prepareSocket(config.guestSocket, identities.core.uid, 11001);
  await prepareSocket(config.adminSocket, identities.core.uid, 11002);
}
const portal = openPortal(config.mode === "production" ? config.database : undefined);
let ready = false, stopping = false;
const servers: Server[] = [];
const pending = new Set<Promise<void>>();
const directory = config.mode === "local" && process.platform !== "win32" ? mkdtempSync(join(tmpdir(), "mwp-core-")) : undefined;
if (directory) {
  process.once("exit", () => { try { rmdirSync(directory); } catch { /* never delete unexpected files */ } });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  ready = false;
  portal.stopStreams();
  const done = Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeIdleConnections();
  }))).then(async () => { await Promise.allSettled([...pending]); });
  const timer = setTimeout(() => {
    console.error("Core konnte nicht innerhalb der Shutdown-Frist beendet werden.");
    for (const server of servers) server.closeAllConnections();
    // Let SQLite/OS recover instead of closing a database still in use by pending handlers.
    process.exit(1);
  }, 25000);
  try { await done; portal.close(); }
  catch { process.exitCode = 1; }
  finally { clearTimeout(timer); }
}
function fatal() {
  process.exitCode = 1;
  console.error("Core konnte nicht gestartet oder betrieben werden.");
  void stop();
}
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });

async function listen(endpoint: string, scope: Scope) {
  if (stopping) throw new Error("stopping");
  const handler = coreHandler(portal, scope, () => ready && !stopping);
  const server = createServer({ headersTimeout: 10000, requestTimeout: 15000, maxHeaderSize: 16384, keepAliveTimeout: 5000, connectionsCheckingInterval:1000 }, (req, res) => {
    const active = handler(req, res);
    pending.add(active);
    void active.finally(() => pending.delete(active)).catch(() => { res.destroy(); });
  });
  if(scope!=="local")new TransportBudget(scope==="guest"?512:48).attach(server);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => { server.removeListener("close", closed); reject(error); };
    const closed = () => { server.removeListener("error", failed); reject(new Error("stopping")); };
    server.once("error", failed);
    server.once("close", closed);
    server.listen(endpoint, () => {
      server.removeListener("error", failed);
      server.removeListener("close", closed);
      resolve();
    });
  });
  server.on("error", fatal);
  if (stopping) throw new Error("stopping");
}
try {
  if (config.mode === "production") {
    await listen(config.guestSocket, "guest");
    finishSocket(config.guestSocket, identities.core.uid, 11001);
    await listen(config.adminSocket, "admin");
    finishSocket(config.adminSocket, identities.core.uid, 11002);
    if (!portal.isReady()) throw new Error("database unready");
    ready = true;
    console.log(JSON.stringify({ service: "core", mode: "production" }));
  } else {
    const endpoint = directory ? join(directory, "health.sock") : "\\\\.\\pipe\\mwp-core-" + randomUUID();
    await listen(endpoint, "local");
    ready = true;
    console.log(JSON.stringify({ service: "core", endpoint }));
  }
} catch { fatal(); }
