#!/usr/bin/env bash
# Local-only scan of final images on a disposable standard GitHub-hosted runner.
# No registry push, artifact/cache upload, or secret values in reports/logs.
set -Eeuo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux && "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || exit 2
[[ -z "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" && "$(docker context show)" == default ]] || exit 2
cd -- "$(dirname -- "$0")/.."
tmp="$(mktemp -d "${RUNNER_TEMP}/mwp-trivy-XXXXXXXX")"
images=()
cleanup(){
  for image in "${images[@]}"; do docker image rm "$image" >/dev/null 2>&1 || true; done
  rm -rf -- "$tmp"
}
trap cleanup EXIT
# SHA-256 of the immutable official release's checksums.txt, checked against published asset metadata.
version=0.77.0
release="https://github.com/aquasecurity/trivy/releases/download/v$version"
checksums="trivy_${version}_checksums.txt"
archive="trivy_${version}_Linux-64bit.tar.gz"
curl --fail --silent --show-error --location --retry 2 --max-time 120 --proto '=https' "$release/$checksums" -o "$tmp/$checksums"
(cd "$tmp"; printf '%s  %s\n' '8bae635124385ea8e63dfbf5308ea30df8de6326a01be38368360b67de65977a' "$checksums" | sha256sum --check)
curl --fail --silent --show-error --location --retry 2 --max-time 180 --proto '=https' "$release/$archive" -o "$tmp/$archive"
(cd "$tmp"; grep -E "^[a-f0-9]{64}  ${archive//./\\.}$" "$checksums" > asset.sha256; test "$(wc -l < asset.sha256)" -eq 1; sha256sum --check asset.sha256; tar -xzf "$archive" trivy)
"$tmp/trivy" --version
status=0
for service in core gateway admin; do
  image="mwp-ci-scan-${service}:${GITHUB_SHA}"
  images+=("$image")
  docker build --platform linux/amd64 --target "$service" --tag "$image" .
  # Scan from the local daemon only. No ignore of unfixed findings. Never echo secret matches.
  if ! "$tmp/trivy" image --image-src docker --cache-dir "$tmp/cache" --scanners vuln,secret --no-progress --format json --output "$tmp/$service.json" --exit-code 0 "$image"; then
    echo "MWP_IMAGE_SCAN_${service}=ERROR"; status=1; continue
  fi
  if ! node --input-type=module - "$tmp/$service.json" "$service" <<'JS'
import fs from "node:fs";
import assert from "node:assert/strict";
const [file,service]=process.argv.slice(2);
const report=JSON.parse(fs.readFileSync(file,"utf8"));
assert(Array.isArray(report.Results)&&report.Results.length>0,"empty image scan results");
const vulns=report.Results.flatMap(x=>x.Vulnerabilities??[]);
const secrets=report.Results.flatMap(x=>x.Secrets??[]);
const blockers=vulns.filter(v=>["HIGH","CRITICAL"].includes(v.Severity));
const safe=s=>String(s??"").replace(/[^a-zA-Z0-9_.:+~-]/g,"?").slice(0,200);
console.log("MWP_IMAGE_SCAN_"+service+"_COUNTS="+JSON.stringify({vulnerabilities:vulns.length,highCritical:blockers.length,secrets:secrets.length}));
for(const v of blockers) console.log([v.Severity,v.VulnerabilityID,v.PkgName,v.InstalledVersion,v.FixedVersion].map(safe).join(" "));
if(blockers.length||secrets.length)process.exit(1);
JS
  then status=1; fi
done
if [[ "$status" == 0 ]]; then echo "MWP_IMAGE_SCAN=PASS"; else echo "MWP_IMAGE_SCAN=FAIL"; fi
exit "$status"
