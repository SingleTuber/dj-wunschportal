import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireCoreLock, prepareSocket, finishSocket, checkDatabaseFile } from "../dist/core/src/production-files.mjs";

const linux=process.platform==="linux";
const uid=process.getuid?.(),gid=process.getgid?.();
function fixture(t) {
  const d=mkdtempSync(join(tmpdir(),"mwp-ipc-test-"));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  return d;
}
test("Linux Core-Lifetime-Lock: zweiter Prozess gesperrt, Freigabe und Fremdpfadschutz",{skip:!linux},t=>{
  const dir=fixture(t), lock=join(dir,"core.lock");
  const fd=acquireCoreLock(lock,uid,gid);
  try{
    const child=spawnSync("/usr/bin/flock",["--exclusive","--nonblock",lock,"true"]);
    assert.equal(child.status,1,"Lock must survive the flock helper process exiting");
    assert.throws(()=>acquireCoreLock(lock,uid,gid),/concurrent Core/);
  }finally{closeSync(fd);}
  const again=acquireCoreLock(lock,uid,gid);closeSync(again);
  assert.equal(lstatSync(lock).mode&0o777,0o600);
  const target=join(dir,"target");writeFileSync(target,"do not change",{mode:0o600});
  const link=join(dir,"link");symlinkSync(target,link);
  assert.throws(()=>acquireCoreLock(link,uid,gid));assert.equal(readFileSync(target,"utf8"),"do not change");
});
test("DB-Pfadprüfung verwirft Symlink und zu offene Dateirechte",{skip:!linux},t=>{
  const dir=fixture(t),db=join(dir,"portal.sqlite");
  assert.doesNotThrow(()=>checkDatabaseFile(db,uid,gid));
  writeFileSync(db,"",{mode:0o644});assert.throws(()=>checkDatabaseFile(db,uid,gid));
  chmodSync(db,0o600);assert.doesNotThrow(()=>checkDatabaseFile(db,uid,gid));
  symlinkSync(db,db+"-wal");assert.throws(()=>checkDatabaseFile(db,uid,gid));
});
test("Native Unix-Socket: aktive und verwaiste Sockets, Gruppenmodus und Fremddatei",{skip:!linux},async t=>{
  const root=fixture(t),dir=join(root,"scope"),socket=join(dir,"core.sock");
  mkdirSync(dir,{mode:0o750});chmodSync(dir,0o2750);
  const lock=acquireCoreLock(join(root,"core.lock"),uid,gid);
  t.after(()=>closeSync(lock));
  await prepareSocket(socket,uid,gid);
  const server=createServer(s=>s.end());
  const former=process.umask(0o077);
  try{server.listen(socket);await once(server,"listening");}finally{process.umask(former);}
  t.after(()=>{if(server.listening)server.close();});
  finishSocket(socket,uid,gid);assert.equal(lstatSync(socket).mode&0o777,0o660);
  try { await assert.rejects(prepareSocket(socket,uid,gid)); assert.equal(existsSync(socket),true); }
  finally { await new Promise(resolve=>server.close(resolve)); }
  // A killed child deliberately leaves a socket inode; normal close would unlink it.
  const child=spawn(process.execPath,["-e",
      'process.umask(0o077);require("node:net").createServer().listen(process.argv[1],()=>console.log("ready"))',socket],
      {stdio:["ignore","pipe","pipe"]});
  let timer;
  try{
    await Promise.race([once(child.stdout,"data"),once(child,"exit").then(()=>{throw Error("child failed");}),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("socket readiness timeout")),5000);})]);
    child.kill("SIGKILL");await once(child,"exit");
  }finally{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null)child.kill("SIGKILL");}
  assert.equal(lstatSync(socket).isSocket(),true);
  await prepareSocket(socket,uid,gid);assert.equal(existsSync(socket),false);
  writeFileSync(socket,"foreign",{mode:0o600});
  await assert.rejects(prepareSocket(socket,uid,gid));assert.equal(readFileSync(socket,"utf8"),"foreign");
  rmSync(socket);symlinkSync(join(root,"core.lock"),socket);
  await assert.rejects(prepareSocket(socket,uid,gid));assert.equal(lstatSync(socket).isSymbolicLink(),true);
});
