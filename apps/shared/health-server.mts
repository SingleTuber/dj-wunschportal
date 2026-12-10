import { createServer } from "node:http";
import { stdout } from "node:process";

export function startHealthServer(service: "gateway" | "admin", rawPort: string): void {
  const port = Number(rawPort);
  if (!/^[0-9]+$/.test(rawPort) || !Number.isInteger(port) || port > 65535) {
    throw new Error("Invalid port for " + service + ": expected 0 to 65535.");
  }

  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ service, status: "ok" }));
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string") {
      stdout.write(JSON.stringify({ service, address: address.address, port: address.port }) + "\n");
    }
  });
}
