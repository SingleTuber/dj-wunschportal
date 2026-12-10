import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";

test("Gateway antwortet auf Loopback mit Health und 404", async () => {
  const child = spawn(process.execPath, ["dist/gateway/src/main.mjs"], {
    env: { ...process.env, MWP_GATEWAY_PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const deadline = AbortSignal.timeout(10000);

  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: deadline }),
      closed.then(([code, signal]) => {
        throw new Error(`Gateway vor der Startmeldung beendet: ${code ?? signal}`);
      })
    ]);
    const { address, port } = JSON.parse(line);
    assert.equal(address, "127.0.0.1");
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const base = `http://${address}:${port}`;

    const health = await fetch(`${base}/health`, { signal: deadline });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { service: "gateway", status: "ok" });

    const unknown = await fetch(`${base}/unbekannt`, { signal: deadline });
    assert.equal(unknown.status, 404);
  } finally {
    lines.close();
    child.kill();
    await closed;
  }
});
