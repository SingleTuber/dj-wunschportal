import { randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHealth } from "./health.mjs";

import { openPortal } from "./portal.mjs";
import { fail } from "../../shared/portal-http.mjs";

const portal = openPortal();
const windows = process.platform === "win32";
const directory = windows ? undefined : mkdtempSync(join(tmpdir(), "mwp-core-"));
const endpoint = directory
  ? join(directory, "health.sock")
  : "\\\\.\\pipe\\mwp-core-" + randomUUID();

const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(getHealth()));
    return;
  }
  portal.route(request, response).catch(error => fail(response, error));
});

if (directory) {
  const privateDirectory = directory;
  process.once("exit", () => rmdirSync(privateDirectory));
}
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  portal.close();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

server.listen(endpoint, () => {
  console.log(JSON.stringify({ service: "core", endpoint }));
});
