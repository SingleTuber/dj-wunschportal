import test from "node:test";
import assert from "node:assert/strict";
import {findServiceProcess} from "../scripts/service-process.mjs";

const uids = {core:10001, gateway:10002, admin:10003};
function serviceProcess(service, {parent=1, uid=uids[service], argv0="node", extra=[]}={}) {
  return {argv:[argv0, `dist/${service}/src/main.mjs`, ...extra], parent, uid};
}
function procfs(processes) {
  return {
    readdirSync(path) {
      assert.equal(path,"/proc");
      return ["self","sys",...Object.keys(processes)];
    },
    readFileSync(path, encoding) {
      assert.equal(encoding,"utf8");
      const [,pid,file] = path.match(/^\/proc\/(\d+)\/(cmdline|status)$/);
      const p=processes[pid];
      if (p.error) throw Object.assign(new Error("synthetic confidential detail"), {code:p.error});
      return file==="cmdline" ? p.argv.join("\0")+"\0" :
        `Name:\tnode\nPPid:\t${p.parent}\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\n`;
    }
  };
}
for (const service of Object.keys(uids)) {
  test(`${service}: distinguish Docker init, real Node, probe, helpers and misleading argv`,()=>{
    const processes={
      1:{argv:["/sbin/docker-init","--","node",`dist/${service}/src/main.mjs`],parent:0,uid:uids[service]},
      8:serviceProcess(service),
      9:serviceProcess(service), // probe PID excluded even if its argv happens to match
      10:{argv:["node","/app/scripts/healthcheck.mjs",service,"live"],parent:1,uid:uids[service]},
      11:{argv:["node","-e",`dist/${service}/src/main.mjs`],parent:1,uid:uids[service]},
      12:{argv:["node",`dist/${service}/src/main.mjs.bak`],parent:1,uid:uids[service]},
      13:serviceProcess(service,{argv0:"not-node"}),
      14:serviceProcess(service,{parent:8}),
      15:serviceProcess(service,{uid:0}),
      16:serviceProcess(service,{extra:["--synthetic"]}),
      17:serviceProcess(service==="core"?"gateway":"core"),
      18:{error:"ENOENT"},
      19:{error:"ESRCH"},
    };
    assert.equal(findServiceProcess(procfs(processes),service,9),"8");
    processes[8]=serviceProcess(service,{argv0:"/usr/local/bin/node"});
    assert.equal(findServiceProcess(procfs(processes),service,9),"8");
    // Old substring logic would also have matched PID 1 and several helpers.
    assert(Object.values(processes).filter(p=>p.argv?.join("\0").includes(`dist/${service}/src/main.mjs`)).length>1);
    delete processes[8];
    assert.throws(()=>findServiceProcess(procfs(processes),service,9), /matches=0/);
    processes[8]=serviceProcess(service);
    processes[20]=serviceProcess(service);
    assert.throws(()=>findServiceProcess(procfs(processes),service,9), /matches=2/);
  });
}
test("refuse unexpected procfs failures without leaking command lines or error details",()=>{
  assert.throws(()=>findServiceProcess(procfs({2:serviceProcess("core"),3:{error:"EACCES"}}),"core",9),
    error=>error.message==="process verification could not read procfs");
  assert.throws(()=>findServiceProcess(procfs({}),"__proto__",9),/unsupported service/);
});
test("reject malformed or partially mismatched UID status",()=>{
  const fs=procfs({2:serviceProcess("core")});
  const read=fs.readFileSync;
  fs.readFileSync=(path,enc)=>path.endsWith("/status") ? "PPid:\t1\nUid:\t10001\t10001\t0\t10001\n" : read(path,enc);
  assert.throws(()=>findServiceProcess(fs,"core",9),/matches=0/);
});
