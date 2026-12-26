import test from "node:test";
import assert from "node:assert/strict";
import {verifyScan} from "../scripts/verify-image-scan.mjs";
const id="sha256:"+"a".repeat(64);
const fixture=()=>({ArtifactType:"container_image",Metadata:{ImageID:id,OS:{Family:"debian"}},Results:[{Class:"os-pkgs",Type:"debian",Packages:[{Name:"libc6",Version:"synthetic"}]}]});
test("R02 scan gate binds image ID and positive inventory, rejects HIGH and secrets",()=>{
  assert(verifyScan(fixture(),"core",id));
  assert.throws(()=>verifyScan(fixture(),"core","sha256:"+"b".repeat(64)));
  assert.throws(()=>verifyScan(fixture(),"admin",id));
  const missing=fixture();missing.Results[0].Packages=[];assert.throws(()=>verifyScan(missing,"core",id));
  const high=fixture();high.Results[0].Vulnerabilities=[{Severity:"HIGH",VulnerabilityID:"TEST",PkgName:"libc6",InstalledVersion:"synthetic"}];
  assert.equal(verifyScan(high,"core",id),false);
  const secret=fixture();secret.Results[0].Secrets=[{Match:"SYNTHETIC"}];assert.equal(verifyScan(secret,"core",id),false);
});
