// Run inside exactly one container. No public HTTP endpoint or secret material.
import { request } from "node:http";
const [service, kind] = process.argv.slice(2);
if (!["core", "gateway", "admin"].includes(service) || !["live","ready"].includes(kind)) process.exit(2);

async function probe(options) {
  return new Promise(resolve => {
    const req = request({ ...options, path: "/health/" + kind, method: "GET", agent: false, signal: AbortSignal.timeout(1800) }, res => {
      let size = 0, text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        size += Buffer.byteLength(chunk);
        if (size > 1024) { res.destroy(); resolve(false); }
        else text += chunk;
      });
      res.on("end", () => {
        try {
          const value = JSON.parse(text);
          resolve(res.statusCode === 200 && value.service === service && value.status === "ok" && (kind === "live" || value.ready === true));
        } catch { resolve(false); }
      });
      res.on("error", () => resolve(false));
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}
const targets = service === "core"
  ? [{ socketPath: "/ipc/guest/core.sock" }, { socketPath: "/ipc/admin/core.sock" }]
  : [{ hostname: "127.0.0.1", port: 3190 }];
const results = await Promise.all(targets.map(probe));
process.exitCode = results.every(Boolean) ? 0 : 1;
