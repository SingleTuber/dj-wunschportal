// Disposable CI only, random synthetic values. No real account data or output of secrets.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, chownSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { provisionCredentialFile } from "./admin-credential-file.mjs";
const root=process.argv[2];
if(process.platform!=="linux"||process.getuid?.()!==0||process.env.CI!=="true"||process.env.GITHUB_ACTIONS!=="true"||
 process.env.RUNNER_ENVIRONMENT!=="github-hosted"||process.env.MWP_ALLOW_ISOLATED_DOCKER_TEST!=="YES"||!/^\/var\/lib\/mwp-ci-[A-Za-z0-9]+$/.test(root??""))throw Error("Refused");
const random=()=>randomBytes(32).toString("base64url");
const oldPassword=readFileSync(join(root,"synthetic-password"),"utf8"),next=random();
await provisionCredentialFile(join(root,"credentials"),"rotate","synthetic-ci",undefined,async()=>next);
writeFileSync(join(root,"rotation-passwords"),JSON.stringify({oldPassword,next}),{mode:0o600,flag:"wx"});
for(const [file,group] of [["g-proof",10002],["a-proof",10003]]){
 const path=join(root,file),old=readFileSync(path,"utf8");
 writeFileSync(path+".old",old,{mode:0o600,flag:"wx"});
 writeFileSync(path+".new",random()+"\n",{mode:0o600,flag:"wx"});
 chownSync(path+".new",0,group);chmodSync(path+".new",0o440);
 renameSync(path+".new",path);
}
console.log("MWP_SYNTHETIC_ROTATION_PREPARED");
