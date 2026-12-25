import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { changedAccounts, provisionablePassword, serializeCredentials, provisionCredentialFile } from "../scripts/admin-credential-file.mjs";
import { createAccountVerifier, parseCredentials } from "../dist/admin/src/auth-credentials.mjs";
import { createAdminSecurity } from "../dist/admin/src/auth-service.mjs";
import { paths } from "../dist/shared/runtime-config.mjs";

const password = () => randomBytes(32).toString("base64url");
test("offline password policy is length and UTF-8 bounded, and excludes terminal controls",()=>{
  assert.equal(provisionablePassword("a".repeat(14)),false);
  assert.ok(provisionablePassword("a".repeat(15)));
  assert.ok(provisionablePassword("ü".repeat(128)));
  assert.equal(provisionablePassword("ü".repeat(129)),false);
  assert.equal(provisionablePassword("a".repeat(14)+"\n"),false);
  assert.equal(provisionablePassword("a".repeat(14)+"\ud800"),false);
});
test("synthetic create, add, rotate and disable maintain exact credential schema and verifier compatibility",async()=>{
  const first=password(), next=password(), other=password();
  const created=await changedAccounts([],"create","dj-one","dj-one",first);
  assert.equal(created.length,1);assert.equal(created[0].role,"DJ_OPERATOR");
  const encoded=serializeCredentials(created);
  assert.ok(!encoded.includes(first));
  assert.deepEqual(parseCredentials(encoded),created);
  const added=await changedAccounts(created,"add","dj-two","dj-two",other);
  assert.equal(added.length,2);
  assert.equal(added[0].hash,created[0].hash);
  assert.equal(added[0].salt,created[0].salt);
  const rotated=await changedAccounts(added,"rotate","dj-one",undefined,next);
  assert.notEqual(rotated[0].salt,created[0].salt);
  assert.notEqual(rotated[0].hash,created[0].hash);
  assert.deepEqual(rotated[1],added[1]);
  const verifier=createAccountVerifier(rotated);
  assert.equal(await verifier.verify("dj-one",first),undefined);
  assert.deepEqual(await verifier.verify("dj-one",next),{id:"dj-one",role:"DJ_OPERATOR"});
  const disabled=await changedAccounts(rotated,"disable","dj-one");
  assert.equal(disabled[0].enabled,false);
  const final=createAccountVerifier(disabled);
  assert.equal(await final.verify("dj-one",next),undefined);
  assert.deepEqual(await final.verify("dj-two",other),{id:"dj-two",role:"DJ_OPERATOR"});
  await assert.rejects(()=>changedAccounts(disabled,"disable","dj-two"));
  await assert.rejects(()=>changedAccounts(disabled,"rotate","dj-one",undefined,next));
});
test("invalid provisioning operations are rejected and do not mutate existing records",async()=>{
  const synthetic=await changedAccounts([],"create","dj-one","dj-one",password());
  const snapshot=serializeCredentials(synthetic);
  for(const [action,id,name,value] of [
    ["create","new","new",password()],["add","dj-one","new",password()],
    ["add","new","dj-one",password()],["add","bad name","new",password()],
    ["rotate","unknown",undefined,password()],["rotate","dj-one",undefined,"short"],
    ["disable","unknown",undefined,undefined],["delete","dj-one",undefined,undefined]
  ]) await assert.rejects(()=>changedAccounts(synthetic,action,id,name,value));
  assert.equal(serializeCredentials(synthetic),snapshot);
});
test("credential CLI refuses piped input, argument passwords and unsafe directories without writing or echoing",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"mwp-provision-"));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"credentials"), secret=password();
  for(const args of [
    ["create",path,"dj","dj"],["create",path,"dj","dj",secret]
  ]){
    const result=spawnSync(process.execPath,["scripts/provision-admin.mjs",...args],{input:secret+"\n",encoding:"utf8",timeout:5000});
    assert.equal(result.status,1);
    assert.ok(!result.stdout.includes(secret)&&!result.stderr.includes(secret));
    assert.deepEqual(readdirSync(dir),[]);
  }
  let asked=false;
  await assert.rejects(()=>provisionCredentialFile(path,"create","dj","dj",async()=>{asked=true;return secret;}));
  assert.equal(asked,false);
  assert.deepEqual(readdirSync(dir),[]);
});
test("Admin service preserves local mode and rejects missing real credentials before production startup", async t=>{
  let called=0;
  const portal=async()=>{called++;};
  const local=createAdminSecurity({mode:"local",service:"admin",port:0},portal);
  await local.route({},{});local.close();
  assert.equal(called,1);
  assert.throws(()=>createAdminSecurity({mode:"local",service:"gateway",port:0},portal));
  if(existsSync(paths.credentials)) {t.diagnostic("Real credential path exists; no production credential was opened by this local test.");return;}
  assert.throws(()=>createAdminSecurity({mode:"production",service:"admin"},portal),/Invalid admin credential configuration/);
  assert.equal(called,1);
});

test("real isolated loopback HTTP login, session, CSRF, logout and stream revocation", async t=>{
  const {createServer,request}=await import("node:http");
  const {createAdminAuthRoute}=await import("../dist/admin/src/auth-route.mjs");
  const {ChallengeStore,SessionStore,LoginGate}=await import("../dist/admin/src/auth-state.mjs");
  const {fail,reply}=await import("../dist/shared/portal-http.mjs");
  const secret=password(), proof=randomBytes(32);
  const accounts=await changedAccounts([],"create","dj","dj",secret);
  const sessions=new SessionStore();
  const challenges=new ChallengeStore();
  const config={mode:"production",service:"admin",origin:"https://dj.example.test",authority:"dj.example.test",proxyPeers:["127.0.0.1"],proxyProof:proof};
  let calls=0;
  let disconnected;
  const streamClosed=new Promise(resolve=>{disconnected=resolve});
  const route=createAdminAuthRoute(config,async(req,res,auth)=>{
    calls++;
    if(req.url==="/ereignisse"){
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.write("data:synthetic\n\n");
      res.once("close",()=>disconnected());
      return;
    }
    if(req.method==="POST"){assert.equal(auth.form.get("name"),"synthetic-event");assert.equal(auth.form.has("csrf"),false);}
    reply(res,200,auth.session.csrf);
  }, challenges, sessions,new LoginGate(createAccountVerifier(accounts)));
  const server=createServer((req,res)=>{void route(req,res).catch(e=>fail(res,e))});
  t.after(()=>{sessions.close();server.closeAllConnections();server.close()});
  await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok)});
  const port=server.address().port;
  const headers={host:config.authority,"x-mwp-proxy-proof":proof.toString("base64url"),"x-mwp-client-ip":"192.0.2.23"};
  function send(path,{cookie,form,origin=config.origin}={}){
    return new Promise((ok,no)=>{
      const req=request({hostname:"127.0.0.1",port,path,method:form?"POST":"GET",headers:{
        ...headers,...(cookie?{cookie}:{}),...(form?{"content-type":"application/x-www-form-urlencoded",origin}:{})
      },signal:AbortSignal.timeout(8000)},res=>{
        let body="";res.setEncoding("utf8");res.on("data",part=>body+=part);
        res.on("end",()=>ok({status:res.statusCode,headers:res.headers,body}));res.on("error",no);
      });
      req.on("error",no);req.end(form?new URLSearchParams(form).toString():undefined);
    });
  }
  assert.equal((await send("/liste")).status,401);
  assert.equal(calls,0);
  const pre=await send("/login");
  assert.equal(pre.status,200);
  const challenge=pre.headers["set-cookie"][0].split(";")[0];
  const csrf=pre.body.match(/name="csrf" value="([A-Za-z0-9_-]{43})"/)[1];
  assert.equal((await send("/login",{cookie:challenge,form:{name:"dj",password:secret,csrf},origin:"https://bad.example.test"})).status,403);
  const login=await send("/login",{cookie:challenge,form:{name:"dj",password:secret,csrf}});
  assert.equal(login.status,303);
  const cookie=login.headers["set-cookie"][0].split(";")[0];
  assert.equal((await send("/login",{cookie:challenge,form:{name:"dj",password:secret,csrf}})).status,403);
  const home=await send("/",{cookie});
  assert.equal(home.status,200);
  const token=home.body;
  assert.equal((await send("/veranstaltung/starten",{cookie,form:{name:"synthetic-event"}})).status,403);
  assert.equal((await send("/veranstaltung/starten",{cookie,form:{name:"synthetic-event",csrf:token}})).status,200);
  const opened=await new Promise((ok,no)=>{
    const req=request({hostname:"127.0.0.1",port,path:"/ereignisse",headers:{...headers,cookie}},res=>{
      if(res.statusCode!==200){res.destroy();no(Error("Synthetic stream failed."));return;}
      res.once("data",()=>ok(res));res.on("error",()=>{});
    });
    req.on("error",no);req.setTimeout(8000,()=>req.destroy());req.end();
  });
  assert.equal(opened.destroyed,false);
  assert.equal((await send("/logout",{cookie,form:{csrf:token}})).status,303);
  await Promise.race([streamClosed,new Promise((_,no)=>{const timer=setTimeout(()=>no(Error("Stream remained open.")),3000);timer.unref()})]);
  assert.equal((await send("/liste",{cookie})).status,401);
});
