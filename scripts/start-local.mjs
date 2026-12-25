import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

if (process.env.MWP_MODE !== undefined && process.env.MWP_MODE !== "local") {
  console.error("start:local erlaubt ausschließlich MWP_MODE=local.");
  process.exit(1);
}
const root = fileURLToPath(new URL("../", import.meta.url));
const children = new Set();
let stopping = false;

function stop() {
  stopping = true;
  for (const child of children) child.kill();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
process.once("exit", stop);

async function start(service, extra = {}) {
  if (stopping) throw new Error("Start abgebrochen.");
  const child = spawn(process.execPath, ["dist/" + service + "/src/main.mjs"], {
    cwd: root, env: { ...process.env, ...extra }, stdio: ["ignore", "pipe", "inherit"]
  });
  children.add(child);
  const closed = once(child, "close").then(() => {
    children.delete(child);
    if (!stopping) {
      process.exitCode = 1;
      console.error("Dienst beendet: " + service);
      stop();
    }
    throw new Error(service + " wurde beendet.");
  });
  const lines = createInterface({ input: child.stdout });
  const signal = AbortSignal.timeout(10000);
  try {
    const [line] = await Promise.race([once(lines, "line", { signal }), closed]);
    return JSON.parse(line);
  } finally {
    lines.close();
    child.stdout.resume();
  }
}

try {
  const { endpoint } = await start("core");
  const extra = { MWP_CORE_ENDPOINT: endpoint };
  const gateway = await start("gateway", extra);
  const admin = await start("admin", { ...extra, MWP_GATEWAY_PORT: String(gateway.port) });
  console.log("Gast: http://127.0.0.1:" + gateway.port + "/wunsch");
  console.log("DJ:   http://127.0.0.1:" + admin.port + "/");
  console.log("Beenden mit Strg+C");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
  stop();
}
