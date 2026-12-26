// Synthetic Backup-A contract only. No filesystem reads, credentials, or live backup operation.
// Explicit allowlist of the two persistent origins that already exist in runtime configuration.
import { canonicalOrigin } from "../dist/shared/runtime-config.mjs";
const keys=["adminOrigin","guestOrigin"];
function exact(value,expected){
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).sort().join("|")!==[...expected].sort().join("|"))
    throw Error("Unexpected Backup-A fields");
}
function origins(value){
  exact(value,keys);
  const guestOrigin=canonicalOrigin(value.guestOrigin,"guestOrigin");
  const adminOrigin=canonicalOrigin(value.adminOrigin,"adminOrigin");
  if(guestOrigin===adminOrigin)throw Error("Origins must be separate");
  return {guestOrigin,adminOrigin};
}
export function serializeBackupA(value){return JSON.stringify({format:"mwp-backup-a-origins",version:1,origins:origins(value)});}
export function readBackupA(text){
  if(typeof text!=="string"||Buffer.byteLength(text)>1024)throw Error("Backup-A size");
  const value=JSON.parse(text);
  exact(value,["format","version","origins"]);
  if(value.format!=="mwp-backup-a-origins"||value.version!==1)throw Error("Backup-A version");
  if(serializeBackupA(value.origins)!==text)throw Error("Noncanonical Backup-A record");
  return origins(value.origins);
}
