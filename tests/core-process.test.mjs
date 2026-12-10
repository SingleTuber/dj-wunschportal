import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { get } from "node:http";
import { createInterface } from "node:readline";
import test from "node:test";

test("Core beantwortet eine Statusabfrage im eigenen Prozess", async () => {
  const child = spawn(process.execPath, ["dist/core/src/main.mjs"], {
    env: { ...process.env, MWP_DB_PATH: ":memory:" },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const signal = AbortSignal.timeout(10000);

  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal }),
      closed.then(([code]) => { throw new Error("Core vorzeitig beendet: " + code); })
    ]);
    const { service, endpoint } = JSON.parse(line);
    assert.equal(service, "core");
    assert.equal(typeof endpoint, "string");

    const response = await new Promise((resolve, reject) => {
      const request = get({ socketPath: endpoint, path: "/health", signal, agent: false }, resolve);
      request.on("error", reject);
    });
    let body = "";
    response.setEncoding("utf8");
    for await (const chunk of response) body += chunk;

    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(body), { service: "core", status: "ok" });
  } finally {
    lines.close();
    child.kill();
    await closed;
  }
});
