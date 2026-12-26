import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyCompose } from "../scripts/check-compose.mjs";
const fixture=()=>JSON.parse(readFileSync(new URL("./compose-foundation.fixture.json",import.meta.url),"utf8"));
test("Gerendertes synthetisches Compose-Modell erfüllt die Isolationsmatrix",()=>assert.doesNotThrow(()=>verifyCompose(fixture())));
const cases=[
  ["publizierte Ports",m=>m.services.gateway.ports=[{published:"3100"}]],
  ["privileged",m=>m.services.admin.privileged=true],
  ["Core an Netzwerk",m=>m.services.core.network_mode="bridge"],
  ["Admin zusätzlich im Gastnetz",m=>m.services.admin.networks.guest={}],
  ["extern erreichbares Netz",m=>m.networks.guest.internal=false],
  ["IPv6 deaktiviert",m=>m.networks.guest.enable_ipv6=false],
  ["überlappende Netze",m=>{m.networks.dj.ipam.config=structuredClone(m.networks.guest.ipam.config);m.services.admin.networks.dj=structuredClone(m.services.gateway.networks.guest);m.services.admin.environment.MWP_LISTEN_ADDRESSES=m.services.gateway.environment.MWP_LISTEN_ADDRESSES;m.services.admin.environment.MWP_TRUSTED_PROXY_PEERS=m.services.gateway.environment.MWP_TRUSTED_PROXY_PEERS;}],
  ["abweichender Peer",m=>m.services.gateway.environment.MWP_TRUSTED_PROXY_PEERS="172.29.220.5,fd42:abcd:220::1"],
  ["Mount gleiche Quelle DBA",m=>m.services.core.volumes[3].source=m.services.core.volumes[0].source],
  ["Mount Quelle unter IPC",m=>m.services.core.volumes[3].source=m.services.core.volumes[0].source+"/data"],
  ["fremder IPC-Mount",m=>m.services.gateway.volumes[0].source=m.services.core.volumes[1].source],
  ["Guest schreibt IPC",m=>m.services.gateway.volumes[0].read_only=false],
  ["Docker-Socket",m=>m.services.gateway.volumes[1].source="/var/run/docker.sock"],
  ["automatische Hostpfaderstellung",m=>m.services.core.volumes[0].bind.create_host_path=true],
  ["Lokaler Ersatzmodus",m=>m.services.admin.environment.MWP_MODE="local"],
  ["falsche Usergruppe",m=>m.services.gateway.group_add.push("11002")],
  ["unsicherer Build-Arg",m=>m.services.admin.build.args={SECRET:"x"}]
];
for(const [label,mutate] of cases)test("Compose verweigert "+label,()=>{const m=fixture();mutate(m);assert.throws(()=>verifyCompose(m));});
test("CI candidate Compose exact tags and no pull; production rejects override",()=>{
 const m=fixture(),sha="a".repeat(40);
 for(const [name,s] of Object.entries(m.services)){s.image="mwp-ci-candidate-"+name+":"+sha;s.pull_policy="never";}
 assert.doesNotThrow(()=>verifyCompose(m,{candidate:sha}));
 assert.throws(()=>verifyCompose(m));
 m.services.core.image="mwp-ci-candidate-gateway:"+sha;
 assert.throws(()=>verifyCompose(m,{candidate:sha}));
});
test("Compose rejects wrong nofile hard or soft limit",()=>{
 for(const key of ["hard","soft"]){const m=fixture();m.services.core.ulimits.nofile[key]=4095;assert.throws(()=>verifyCompose(m));}
});
