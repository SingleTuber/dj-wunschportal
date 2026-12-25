#!/usr/bin/env bash
# Only for an explicitly authorized disposable Linux CI runner with an empty Docker daemon.
# Never run on mwp-server or against production Docker; no global cleanup.
set -Eeuo pipefail
[[ "${CI:-}" == true && "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${MWP_ALLOW_ISOLATED_DOCKER_TEST:-}" == YES && "$(id -u)" == 0 ]] || {
  echo "MWP_COMPOSE_SMOKE=REFUSED (requires disposable GitHub-hosted root CI and explicit opt-in)" >&2; exit 2;
}
[[ -z "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]] || exit 2
[[ "$(docker context show)" == default && -z "$(docker ps -aq)" ]] || exit 2
cd -- "$(dirname -- "$0")/.."
root="$(mktemp -d /var/lib/mwp-ci-XXXXXXXX)"
project="mwp-ci-$(basename "$root" | tr '[:upper:]' '[:lower:]')"
export COMPOSE_PROJECT_NAME="$project"
envfile="$root/test.env"
compose=(docker compose --project-name "$project" --env-file "$envfile" -f compose.yml)
cleanup(){
  local ec=$?
  trap - EXIT
  if [[ -f "$envfile" ]]; then
    "${compose[@]}" down --timeout 30 --remove-orphans --rmi local || ec=1
  fi
  rm -rf -- "$root"
  exit "$ec"
}
trap cleanup EXIT
# No inherited MWP config may override the deliberately synthetic test environment.
while IFS='=' read -r name _; do [[ "$name" != MWP_* || "$name" == MWP_ALLOW_ISOLATED_DOCKER_TEST ]] || unset "$name"; done < <(env)
install -d -m 0700 -o 10001 -g 10001 "$root/data" "$root/lock"
install -d -m 2750 -o 10001 -g 11001 "$root/guest"
install -d -m 2750 -o 10001 -g 11002 "$root/admin"
node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url")+"\n")' > "$root/g-proof"
node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url")+"\n")' > "$root/a-proof"
node scripts/prepare-admin-auth-native.mjs "$root"
chown root:10002 "$root/g-proof"; chown root:10003 "$root/a-proof" "$root/credentials"
chmod 0440 "$root/g-proof" "$root/a-proof" "$root/credentials"
cat > "$envfile" <<ENV
MWP_GUEST_IPC_DIR=$root/guest
MWP_ADMIN_IPC_DIR=$root/admin
MWP_CORE_LOCK_DIR=$root/lock
MWP_DATA_DIR=$root/data
MWP_GATEWAY_PROOF_FILE=$root/g-proof
MWP_ADMIN_PROOF_FILE=$root/a-proof
MWP_ADMIN_CREDENTIAL_FILE=$root/credentials
MWP_GATEWAY_V4=172.29.220.2
MWP_GATEWAY_V6=fd42:abcd:220::2
MWP_GUEST_BRIDGE_V4=172.29.220.1
MWP_GUEST_BRIDGE_V6=fd42:abcd:220::1
MWP_GUEST_SUBNET_V4=172.29.220.0/29
MWP_GUEST_SUBNET_V6=fd42:abcd:220::/64
MWP_ADMIN_V4=172.29.221.2
MWP_ADMIN_V6=fd42:abcd:221::2
MWP_ADMIN_BRIDGE_V4=172.29.221.1
MWP_ADMIN_BRIDGE_V6=fd42:abcd:221::1
MWP_ADMIN_SUBNET_V4=172.29.221.0/29
MWP_ADMIN_SUBNET_V6=fd42:abcd:221::/64
MWP_PUBLIC_GUEST_ORIGIN=https://music.example.test
MWP_ADMIN_ORIGIN=https://dj.example.test
ENV
"${compose[@]}" config --format json | node scripts/check-compose.mjs --host
"${compose[@]}" up -d --build
# Intentionally don't use up --wait: gateway/admin readiness remains false in this phase.
for svc in gateway admin; do
  for ((i=0;i<30;i++)); do
    if "${compose[@]}" exec -T "$svc" node /app/scripts/healthcheck.mjs "$svc" live >/dev/null 2>&1; then break; fi
    sleep 1
  done
  "${compose[@]}" exec -T "$svc" node /app/scripts/healthcheck.mjs "$svc" live
  if "${compose[@]}" exec -T "$svc" node /app/scripts/healthcheck.mjs "$svc" ready; then echo "Unexpected web readiness"; exit 1; fi
done
"${compose[@]}" exec -T core node /app/scripts/healthcheck.mjs core ready
# Inspect actual Docker resource state without printing environment or secrets.
for svc in core gateway admin; do
  docker inspect "$("${compose[@]}" ps -q "$svc")" | node --input-type=module -e '
import assert from "node:assert/strict"; import fs from "node:fs";
const s=process.argv[1],x=JSON.parse(fs.readFileSync(0))[0],h=x.HostConfig;
assert(h.ReadonlyRootfs&&!h.Privileged&&h.Init&&h.CapDrop.includes("ALL"));
assert(h.SecurityOpt.some(v=>v.startsWith("no-new-privileges")));
assert.equal(x.Config.User,({core:"10001:10001",gateway:"10002:10002",admin:"10003:10003"})[s]);
assert.equal(Object.keys(h.PortBindings??{}).length,0);
assert(!h.PublishAllPorts);assert(!(h.Devices??[]).length);assert(!x.Mounts.some(v=>v.Destination.includes("docker.sock")));
assert.equal(h.NetworkMode,s==="core"?"none":process.env.COMPOSE_PROJECT_NAME+(s==="gateway"?"_guest":"_dj"));
' "$svc"
done
for net in guest dj; do
  docker network inspect "${project}_$net" | node -e 'const x=JSON.parse(require("fs").readFileSync(0))[0];if(!x.Internal||!x.EnableIPv6||Object.keys(x.Containers).length!==1)process.exit(1)'
done
echo "MWP_CONTAINER_INSPECT=PASS"
# Check the actual running image's version, build-tool absence and Debian security updates.
# Use the container's own package metadata (not the host); never remove scan metadata.
for svc in core gateway admin; do
  "${compose[@]}" exec -T "$svc" node --input-type=module - "$svc" <<'JS'
import assert from "node:assert/strict";
import fs from "node:fs";
import {spawnSync} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
const service=process.argv[2];
assert.equal(process.version,"v24.24.0");
assert.equal(process.versions.openssl,"3.5.10");
console.log("MWP_NODE_RUNTIME_"+service+"="+JSON.stringify({node:process.version,openssl:process.versions.openssl,sqlite:process.versions.sqlite,undici:process.versions.undici,icu:process.versions.icu,modules:process.versions.modules}));
for(const path of ["/usr/local/lib/node_modules","/usr/local/bin/npm","/usr/local/bin/npx","/usr/local/bin/yarn","/usr/local/bin/corepack","/opt/yarn","/usr/local/include/node"]){
 assert(!fs.existsSync(path),"unexpected build-tool path: "+path);
}
for(const command of ["npm","npx","yarn","corepack","tsc","curl","wget","ssh","git"]){
 const result=spawnSync(command,["--version"],{encoding:"utf8",timeout:2000});
 assert.equal(result.error?.code,"ENOENT","unexpected runtime command: "+command);
}
const versions={"apt":"3.0.4","libapt-pkg7.0":"3.0.4","libc-bin":"2.41-12+deb13u6","libc6":"2.41-12+deb13u6","libssl3t64":"3.5.10-1~deb13u1","openssl-provider-legacy":"3.5.10-1~deb13u1","libzstd1":"1.5.7+dfsg-1+deb13u1","login.defs":"1:4.17.5-0+deb13u1","passwd":"1:4.17.5-0+deb13u1","zlib1g":"1:1.3.dfsg+really1.3.1-1+deb13u1"};
for(const [pkg,min] of Object.entries(versions)){
 const result=spawnSync("/usr/bin/dpkg-query",["-W","-f=${Version}",pkg],{encoding:"utf8"});
 assert.equal(result.status,0,"missing package inventory: "+pkg);
 assert.equal(spawnSync("/usr/bin/dpkg",["--compare-versions",result.stdout,"ge",min]).status,0,"below known security fix: "+pkg);
}
assert.equal(fs.existsSync("/app/node_modules"),service==="admin");
const db=new DatabaseSync(":memory:"); assert.equal(db.prepare("SELECT 1 AS value").get().value,1);db.close();
if(service==="core"){
 const r=spawnSync("/usr/bin/flock",["--version"],{encoding:"utf8"}); assert.equal(r.status,0);
}
console.log("MWP_RUNTIME_MINIMAL_"+service+"=PASS");
JS
done

for svc in gateway admin; do
  "${compose[@]}" exec -T "$svc" node --input-type=module - "$svc" <<'JS'
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
const s=process.argv[2],guest=s==="gateway", own=guest?"guest":"admin",other=guest?"admin":"guest";
assert.equal(process.getuid(), guest?10002:10003);
assert.equal(process.getgid(),guest?10002:10003);
assert.deepEqual(process.getgroups().sort((a,b)=>a-b),guest?[10002,11001]:[10003,11002]);
assert.equal(fs.statSync("/ipc/"+own).mode&0o7777,0o2750);
assert.equal(fs.statSync("/ipc/"+own+"/core.sock").mode&0o777,0o660);
assert.equal(fs.statSync("/ipc/"+own+"/core.sock").uid,10001);
assert.equal(fs.statSync("/ipc/"+own+"/core.sock").gid,guest?11001:11002);
for(const p of ["/ipc/"+other,"/data/portal.sqlite","/ipc/lock/core.lock","/var/run/docker.sock"])assert.throws(()=>fs.statSync(p));
assert.throws(()=>fs.writeFileSync("/app/forbidden","x"));
assert.throws(()=>fs.writeFileSync("/ipc/"+own+"/forbidden","x"));
async function request(method,path) {
 return new Promise((resolve,reject)=>{const r=http.request({socketPath:"/ipc/"+own+"/core.sock",method,path,signal:AbortSignal.timeout(2000)},res=>{res.resume();res.on("end",()=>resolve(res.statusCode))});r.on("error",reject);r.end()});
}
assert.equal(await request("GET","/health/ready"),200);
assert.equal(await request("GET",guest?"/requests":"/submissions"),403);
assert.equal(await request("POST",guest?"/event/end":"/requests"),403);
// With even the correct per-service proof, a peer from the container itself is denied.
const host=guest?"music.example.test":"dj.example.test";
const proof=fs.readFileSync("/run/mwp-secrets/proxy","utf8").trim();
const ownAddrs=guest?["172.29.220.2","fd42:abcd:220::2"]:["172.29.221.2","fd42:abcd:221::2"];
const otherAddrs=guest?["172.29.221.2","fd42:abcd:221::2"]:["172.29.220.2","fd42:abcd:220::2"];
for(const hostname of ownAddrs){
 const status=await new Promise((resolve,reject)=>{
  const r=http.get({hostname,port:guest?3100:3101,path:guest?"/wunsch":"/",headers:{host,"x-mwp-proxy-proof":proof,"x-mwp-client-ip":"192.0.2.23"},signal:AbortSignal.timeout(3000)},res=>{res.resume();res.on("end",()=>resolve(res.statusCode))});
  r.on("error",reject);
 });
 assert.equal(status,403,"untrusted peer must not reach release gate");
}
function unreachable(host,port){
 return new Promise((resolve,reject)=>{
  const s=net.createConnection({host,port});s.setTimeout(3000);
  s.once("connect",()=>{s.destroy();reject(Error("unexpected TCP connection"));});
  s.once("timeout",()=>{s.destroy();resolve();});
  s.once("error",e=>{s.destroy();if(["ENETUNREACH","EHOSTUNREACH","ECONNREFUSED","ETIMEDOUT","EACCES","EPERM"].includes(e.code))resolve();else reject(e);});
 });
}
for(const address of otherAddrs)await unreachable(address,guest?3101:3100);
for(const address of ownAddrs)await unreachable(address,3190);
// Internal bridge must not install a usable default IPv4 or IPv6 route.
// The Linux IPv6 table includes reject/default entries; only a non-reject route is a failure.
const v4=fs.readFileSync("/proc/net/route","utf8").trim().split("\n").slice(1).map(l=>l.trim().split(/\s+/));
assert(!v4.some(r=>r[1]==="00000000"&&(parseInt(r[3],16)&1)),"unexpected IPv4 default");
const v6=fs.readFileSync("/proc/net/ipv6_route","utf8").trim().split("\n").map(l=>l.trim().split(/\s+/));
assert(!v6.some(r=>r[0]==="0".repeat(32)&&r[1]==="00"&&r[9]!=="lo"&&(parseInt(r[8],16)&1)&&!(parseInt(r[8],16)&0x200)),"unexpected IPv6 default");

JS
done
echo "MWP_IPC_AND_NETWORK_ISOLATION=PASS"
# Host-to-bridge request: a valid peer/proof must reach only the 503 release gate.
# Test v4/v6, missing/wrong proof, mismatched Host/Origin; never print proof.
node --input-type=module - "$root" <<'JS'
import assert from "node:assert/strict"; import fs from "node:fs"; import http from "node:http";
for(const [v4,v6,host,port,file,path] of [
 ["172.29.220.2","fd42:abcd:220::2","music.example.test",3100,"g-proof","/wunsch"],
 ["172.29.221.2","fd42:abcd:221::2","dj.example.test",3101,"a-proof","/"]
]){
 const proof=fs.readFileSync(process.argv[2]+"/"+file,"utf8").trim();
 for(const hostname of [v4,v6]){
  const headers={host,"x-mwp-proxy-proof":proof,"x-mwp-client-ip":"192.0.2.23"};
  async function req(h,p=path,method="GET"){
   return new Promise((resolve,reject)=>{const r=http.request({hostname,port,path:p,method,headers:h,signal:AbortSignal.timeout(2000)},res=>{res.resume();res.on("end",()=>resolve(res.statusCode))});r.on("error",reject);r.end()});
  }
  assert.equal(await req(headers),503);
  assert.equal(await req(Object.fromEntries(Object.entries(headers).filter(([k])=>k!=="x-mwp-proxy-proof"))),403);
  assert.equal(await req({...headers,"x-mwp-proxy-proof":Buffer.alloc(32).toString("base64url")}),403);
  assert.equal(await req({...headers,host:"wrong.example.test"}),403);
  assert.equal(await req({...headers,origin:"https://wrong.example.test"},path,"POST"),403);
  assert.equal(await req(headers,"/health/ready"),404);
 }
}
JS
echo "MWP_PROXY_PEER_PROOF_MATRIX=PASS"
# Exercise the real credential loader and auth route with a non-published ephemeral loopback listener.
# The password is random synthetic data; pass it via stdin, never argv/env/logs.
"${compose[@]}" exec -T admin node --input-type=module -e "$(cat scripts/check-admin-auth-native.mjs)" < "$root/synthetic-password"
# Test event is created through the admin-only scoped IPC endpoint, not the gated web handler.
"${compose[@]}" exec -T admin node --input-type=module - <<'JS'
import assert from "node:assert/strict"; import http from "node:http";
const status=await new Promise((resolve,reject)=>{
 const r=http.request({socketPath:"/ipc/admin/core.sock",path:"/event/start",method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},signal:AbortSignal.timeout(2000)},res=>{res.resume();res.on("end",()=>resolve(res.statusCode))});
 r.on("error",reject);r.end("name=synthetic-ci-event");
});
assert.equal(status,201);
JS
# Real Gateway guest identity + scoped Core IPC in disposable synthetic CI only.
"${compose[@]}" exec -T gateway node --input-type=module - < scripts/check-guest-identity-native.mjs
# F11: run guest load concurrently with authenticated DJ action on the separate admin scope.
# Output contains only synthetic aggregate status/metrics, never proof/cookies/password.
"${compose[@]}" exec -T gateway node --input-type=module - < scripts/check-f11-guest-native.mjs > "$root/f11-load.log" 2>&1 &
f11_pid=$!
for ((i=0;i<45;i++)); do
  if grep -q '^MWP_NATIVE_F11_DJ_WINDOW=OPEN$' "$root/f11-load.log"; then break; fi
  if ! kill -0 "$f11_pid" 2>/dev/null; then break; fi
  sleep 1
done
if ! grep -q '^MWP_NATIVE_F11_DJ_WINDOW=OPEN$' "$root/f11-load.log"; then
  cat "$root/f11-load.log"; exit 1
fi
if ! "${compose[@]}" exec -T admin node --input-type=module -e "$(cat scripts/check-f11-dj-native.mjs)" < "$root/synthetic-password"; then cat "$root/f11-load.log"; exit 1; fi
if ! wait "$f11_pid"; then cat "$root/f11-load.log"; exit 1; fi
cat "$root/f11-load.log"
grep -q '^MWP_NATIVE_F11_GUEST_LOAD=PASS$' "$root/f11-load.log"
# Abrupt Core exit/recreation must recover the socket and SQLite without deleting the data directory.
"${compose[@]}" kill -s SIGKILL core
"${compose[@]}" up -d --no-deps core
for ((i=0;i<45;i++)); do
 if "${compose[@]}" exec -T core node /app/scripts/healthcheck.mjs core ready >/dev/null 2>&1; then break; fi
 sleep 1
done
"${compose[@]}" exec -T core node /app/scripts/healthcheck.mjs core ready
"${compose[@]}" exec -T admin node --input-type=module - <<'JS'
import assert from "node:assert/strict"; import http from "node:http";
const event=await new Promise((resolve,reject)=>{
 const r=http.get({socketPath:"/ipc/admin/core.sock",path:"/requests",signal:AbortSignal.timeout(2000)},res=>{assert.equal(res.statusCode,200);let data="";res.setEncoding("utf8");res.on("data",c=>data+=c);res.on("end",()=>resolve(JSON.parse(data).event));});
 r.on("error",reject);
});
assert.equal(event.name,"synthetic-ci-event");
JS
echo "MWP_RESTART_PERSISTENCE=PASS"
echo "MWP_COMPOSE_SMOKE=PASS (foundation only; web services intentionally gated)"
