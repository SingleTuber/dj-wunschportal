import { randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHealth } from "./health.mjs";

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
  response.writeHead(404);
  response.end();
});

if (directory) {
  const privateDirectory = directory;
  process.once("exit", () => rmdirSync(privateDirectory));
}
process.once("SIGINT", () => server.close());
process.once("SIGTERM", () => server.close());

server.listen(endpoint, () => {
  console.log(JSON.stringify({ service: "core", endpoint }));
});
