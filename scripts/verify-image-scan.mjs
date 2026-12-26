import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
export function verifyScan(report, service, id) {
  assert(["core","gateway","admin"].includes(service));
  assert.match(id,/^sha256:[a-f0-9]{64}$/);
  assert.equal(report.ArtifactType,"container_image");
  assert.equal(report.Metadata?.ImageID,id,"scan image ID mismatch");
  assert.equal(report.Metadata?.OS?.Family,"debian","OS coverage missing");
  assert(Array.isArray(report.Results)&&report.Results.length>0);
  const os=report.Results.filter(r=>r.Class==="os-pkgs"&&r.Type==="debian");
  assert.equal(os.length,1,"Debian package coverage missing");
  assert(os[0].Packages?.length>0,"empty OS package list");
  assert(os[0].Packages.some(p=>p.Name==="libc6"),"expected Debian inventory absent");
  // The admin target includes one production npm dependency; no npm tree is expected elsewhere.
  if(service==="admin")assert(report.Results.some(r=>r.Class==="lang-pkgs"&&r.Packages?.some(p=>p.Name==="qrcode-terminal")),"npm coverage missing");
  const vulns=report.Results.flatMap(x=>x.Vulnerabilities??[]);
  const secrets=report.Results.flatMap(x=>x.Secrets??[]);
  const safe=s=>String(s??"").replace(/[^a-zA-Z0-9_./:+~-]/g,"?").slice(0,200);
  for(const v of vulns)assert(["UNKNOWN","LOW","MEDIUM","HIGH","CRITICAL"].includes(v.Severity)&&v.VulnerabilityID&&v.PkgName&&v.InstalledVersion,"malformed vulnerability record");
  const blockers=vulns.filter(v=>["HIGH","CRITICAL"].includes(v.Severity));
  console.log("MWP_IMAGE_SCAN_"+service+"_COUNTS="+JSON.stringify({vulnerabilities:vulns.length,highCritical:blockers.length,secrets:secrets.length}));
  for(const result of report.Results){
    for(const pkg of result.Packages??[]) console.log(["PKG",result.Class,pkg.Name,pkg.Version].map(safe).join(" "));
    for(const v of result.Vulnerabilities??[]) console.log([v.Severity,v.VulnerabilityID,v.PkgName,v.InstalledVersion,v.FixedVersion].map(safe).join(" "));
  }
  return !blockers.length&&!secrets.length;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{const [file,service,id]=process.argv.slice(2);if(!verifyScan(JSON.parse(readFileSync(file,"utf8")),service,id))process.exitCode=1;}
  catch(error){console.error("MWP_SCAN_VERIFICATION=FAIL (identity, coverage or report validation)");process.exitCode=1;}
}
