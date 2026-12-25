import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isIP } from "node:net";

export type WebService = "gateway" | "admin";
export type Mode = "local" | "production";
export const paths = {
  guest: "/ipc/guest/core.sock",
  admin: "/ipc/admin/core.sock",
  lock: "/ipc/lock/core.lock",
  database: "/data/portal.sqlite",
  proxyProof: "/run/mwp-secrets/proxy",
  credentials: "/run/mwp-secrets/credentials"
} as const;
export const identities = {
  core: { uid: 10001, gid: 10001, groups: [11001, 11002] },
  gateway: { uid: 10002, gid: 10002, groups: [11001] },
  admin: { uid: 10003, gid: 10003, groups: [11002] }
} as const;

export type LocalWebConfig = {
  mode: "local"; service: WebService; port: number; endpoint?: string;
};
export type ProductionWebConfig = {
  mode: "production"; service: WebService; port: number;
  endpoint: string; bindAddresses: string[]; proxyPeers: string[];
  origin: string; authority: string; guestOrigin: string;
  proxyProof: Buffer; healthPort: number;
};
export type WebConfig = LocalWebConfig | ProductionWebConfig;
export type CoreConfig =
  | { mode: "local" }
  | { mode: "production"; guestSocket: string; adminSocket: string; database: string; lock: string };

type Env = NodeJS.ProcessEnv;
const productionOnly = [
  "MWP_LISTEN_ADDRESSES", "MWP_TRUSTED_PROXY_PEERS", "MWP_ADMIN_ORIGIN",
  "MWP_PROXY_SECRET_FILE", "MWP_CORE_GUEST_SOCKET", "MWP_CORE_ADMIN_SOCKET",
  "MWP_HEALTH_PORT", "MWP_ADMIN_CREDENTIAL_FILE"
];

function invalid(key: string): never {
  // Never include untrusted configuration values or secret contents in startup logs.
  throw new Error("Invalid or missing runtime configuration: " + key);
}
function reject(env: Env, keys: readonly string[]) {
  for (const key of keys) if (env[key] !== undefined) invalid(key);
}
function expected(env: Env, key: string, value: string) {
  if (env[key] !== value) invalid(key);
  return value;
}
export function modeOf(env: Env = process.env): Mode {
  const mode = env.MWP_MODE ?? "local";
  if (mode !== "local" && mode !== "production") invalid("MWP_MODE");
  if (mode === "local") reject(env, productionOnly);
  return mode;
}

export function normalizeIP(input: string): string | undefined {
  if (input.includes("%")) return undefined;
  const family = isIP(input);
  if (family === 4) return input;
  if (family !== 6) return undefined;
  const normalized = new URL("http://[" + input + "]/").hostname.slice(1, -1);
  // Canonicalize mapped IPv4 for peer comparison; never configure mapped bind addresses.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  if (!mapped) return normalized;
  const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}
function privateIP(input: string): string | undefined {
  const canonical = normalizeIP(input);
  if (!canonical || isIP(input) !== isIP(canonical)) return undefined;
  if (isIP(canonical) === 6) return /^f[cd][0-9a-f]{2}:/.test(canonical) ? canonical : undefined;
  const [a, b] = canonical.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ? canonical : undefined;
}
function privatePair(value: string | undefined, key: string): string[] {
  const addresses = value?.split(",").map(privateIP);
  if (!addresses || addresses.length !== 2 || !addresses[0] || !addresses[1] ||
      isIP(addresses[0]) === isIP(addresses[1])) invalid(key);
  return [addresses[0], addresses[1]];
}
export function canonicalOrigin(value: string | undefined, key: string): string {
  if (!value || value.length > 253 + 8 || !value.startsWith("https://")) invalid(key);
  let u: URL;
  try { u = new URL(value); } catch { return invalid(key); }
  const labels = u.hostname.split(".");
  if (u.origin !== value || u.protocol !== "https:" || u.port || u.username || u.password ||
      labels.length < 2 || isIP(u.hostname) || u.hostname.length > 253 ||
      !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) invalid(key);
  return u.origin;
}

export function assertIdentity(service: keyof typeof identities) {
  const id = identities[service];
  if (process.platform !== "linux" || process.getuid?.() !== id.uid || process.getgid?.() !== id.gid) invalid("service identity");
  const groups = process.getgroups?.() ?? [];
  const allowed: number[] = [id.gid, ...id.groups];
  if (!id.groups.every(g => groups.includes(g)) || groups.some(g => !allowed.includes(g))) invalid("service groups");
}

export function decodeProof(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return undefined;
  const result = Buffer.from(value, "base64url");
  return result.length === 32 && result.toString("base64url") === value ? result : undefined;
}
function readProof(path: string): Buffer {
  // O_NOFOLLOW, bounded read and fstat prevent reading replacement symlinks or arbitrary devices.
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== 0 || stat.gid !== process.getgid?.() ||
        (stat.mode & 0o7777) !== 0o440 || stat.size < 43 || stat.size > 44) invalid("proxy proof file");
    const buf = Buffer.alloc(45);
    const count = readSync(fd, buf, 0, buf.length, null);
    if (count !== stat.size) invalid("proxy proof file");
    const raw = buf.subarray(0, count).toString("utf8");
    const proof = decodeProof(raw.endsWith("\n") ? raw.slice(0, -1) : raw);
    if (!proof) invalid("proxy proof file");
    return proof;
  } catch { return invalid("proxy proof file"); }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function parseWebConfig(service: WebService, env: Env, proofLoader: (path: string) => Buffer): WebConfig {
  const mode = modeOf(env);
  const ownPort = service === "gateway" ? "MWP_GATEWAY_PORT" : "MWP_ADMIN_PORT";
  const defaultPort = service === "gateway" ? 3100 : 3101;
  const raw = env[ownPort] ?? String(defaultPort);
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port > 65535) invalid(ownPort);
  if (mode === "local") return { mode, service, port, endpoint: env.MWP_CORE_ENDPOINT };
  if (port !== defaultPort) invalid(ownPort);
  reject(env, ["MWP_CORE_ENDPOINT", "MWP_DB_PATH", "MWP_EVENT_ID",
    service === "gateway" ? "MWP_CORE_ADMIN_SOCKET" : "MWP_CORE_GUEST_SOCKET"]);
  const endpoint = service === "gateway"
    ? expected(env, "MWP_CORE_GUEST_SOCKET", paths.guest)
    : expected(env, "MWP_CORE_ADMIN_SOCKET", paths.admin);
  const bindAddresses = privatePair(env.MWP_LISTEN_ADDRESSES, "MWP_LISTEN_ADDRESSES");
  const proxyPeers = privatePair(env.MWP_TRUSTED_PROXY_PEERS, "MWP_TRUSTED_PROXY_PEERS");
  if (proxyPeers.some(peer => bindAddresses.includes(peer))) invalid("MWP_TRUSTED_PROXY_PEERS");
  const guestOrigin = canonicalOrigin(env.MWP_PUBLIC_GUEST_ORIGIN, "MWP_PUBLIC_GUEST_ORIGIN");
  const adminOrigin = canonicalOrigin(env.MWP_ADMIN_ORIGIN, "MWP_ADMIN_ORIGIN");
  if (guestOrigin === adminOrigin) invalid("MWP_ADMIN_ORIGIN");
  const origin = service === "gateway" ? guestOrigin : adminOrigin;
  if (service === "admin") expected(env, "MWP_ADMIN_CREDENTIAL_FILE", paths.credentials);
  else reject(env, ["MWP_ADMIN_CREDENTIAL_FILE"]);
  const healthPort = Number(env.MWP_HEALTH_PORT ?? "3190");
  if (healthPort !== 3190 || (env.MWP_HEALTH_PORT !== undefined && env.MWP_HEALTH_PORT !== "3190")) invalid("MWP_HEALTH_PORT");
  const proxyProof = proofLoader(expected(env, "MWP_PROXY_SECRET_FILE", paths.proxyProof));
  if (!Buffer.isBuffer(proxyProof) || proxyProof.length !== 32) invalid("proxy proof file");
  return { mode, service, port, bindAddresses, proxyPeers, origin, guestOrigin,
    endpoint, authority: new URL(origin).host, proxyProof: Buffer.from(proxyProof), healthPort };
}
export function loadWebConfig(service: WebService): WebConfig {
  if (modeOf() === "production") assertIdentity(service);
  return parseWebConfig(service, process.env, readProof);
}
export function loadCoreConfig(env: Env = process.env): CoreConfig {
  const mode = modeOf(env);
  if (mode === "local") return { mode };
  reject(env, ["MWP_CORE_ENDPOINT", "MWP_GATEWAY_PORT", "MWP_ADMIN_PORT", "MWP_LISTEN_ADDRESSES",
    "MWP_TRUSTED_PROXY_PEERS", "MWP_PUBLIC_GUEST_ORIGIN", "MWP_ADMIN_ORIGIN",
    "MWP_PROXY_SECRET_FILE", "MWP_HEALTH_PORT", "MWP_ADMIN_CREDENTIAL_FILE", "MWP_EVENT_ID"]);
  return { mode, guestSocket: expected(env, "MWP_CORE_GUEST_SOCKET", paths.guest),
    adminSocket: expected(env, "MWP_CORE_ADMIN_SOCKET", paths.admin),
    database: expected(env, "MWP_DB_PATH", paths.database), lock: paths.lock };
}
