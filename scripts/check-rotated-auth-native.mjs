// Disposable admin container after rotation and forced replacement. Secrets from stdin only.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {loadCredentials,createAccountVerifier} from "/app/dist/admin/src/auth-credentials.mjs";
import {loadWebConfig} from "/app/dist/shared/runtime-config.mjs";
const {oldPassword,next}=JSON.parse(readFileSync(0,"utf8"));
const config=loadWebConfig("admin");
assert(config.mode==="production"&&process.getuid?.()===10003);
const verifier=createAccountVerifier(loadCredentials("/run/mwp-secrets/credentials"));
assert.equal(await verifier.verify("synthetic-ci",oldPassword),undefined);
assert.equal((await verifier.verify("synthetic-ci",next))?.id,"synthetic-ci");
console.log("MWP_NATIVE_ROTATED_ACCOUNT=PASS");
