import { createServer } from "node:http";
import { env, stdout } from "node:process";

const rawPort = env.MWP_GATEWAY_PORT ?? "3100";
const port = Number(rawPort);
if (!/^[0-9]+$/.test(rawPort) || !Number.isInteger(port) || port > 65535) {
  throw new Error("MWP_GATEWAY_PORT muss eine Portnummer von 0 bis 65535 sein.");
}

const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ service: "gateway", status: "ok" }));
    return;
  }
  response.writeHead(404);
  response.end();
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") {
    stdout.write(JSON.stringify({
      service: "gateway",
      address: address.address,
      port: address.port
    }) + "\n");
  }
});
