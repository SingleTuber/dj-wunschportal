import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";

function startService(service, portVariable) {
  const child = spawn(process.execPath, ["dist/" + service + "/src/main.mjs"], {
    env: { ...process.env, [portVariable]: "0" },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const deadline = AbortSignal.timeout(10000);
  const ready = Promise.race([
    once(lines, "line", { signal: deadline }).then(([line]) => JSON.parse(line)),
    closed.then(([code, signal]) => {
      throw new Error(service + " exited before startup: " + (code ?? signal));
    })
  ]);
  return {
    ready,
    async stop() {
      lines.close();
      child.kill();
      await closed;
    }
  };
}

test("Gateway und Administration antworten getrennt auf Loopback", async () => {
  const gateway = startService("gateway", "MWP_GATEWAY_PORT");
  const admin = startService("admin", "MWP_ADMIN_PORT");
  try {
    const [guestAddress, adminAddress] = await Promise.all([gateway.ready, admin.ready]);
    assert.notEqual(guestAddress.port, adminAddress.port);

    for (const [service, address] of [["gateway", guestAddress], ["admin", adminAddress]]) {
      assert.equal(address.service, service);
      assert.equal(address.address, "127.0.0.1");
      assert.ok(Number.isInteger(address.port) && address.port > 0 && address.port <= 65535);

      const base = "http://127.0.0.1:" + address.port;
      const health = await fetch(base + "/health", { signal: AbortSignal.timeout(5000) });
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { service, status: "ok" });

      const unknown = await fetch(base + "/unbekannt", { signal: AbortSignal.timeout(5000) });
      assert.equal(unknown.status, 404);
    }
  } finally {
    await Promise.all([gateway.stop(), admin.stop()]);
  }
});
