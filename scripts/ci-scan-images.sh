#!/usr/bin/env bash
# Local-only scan of final images on a disposable standard GitHub-hosted runner.
# No registry push, artifact/cache upload, or secret values in reports/logs.
set -Eeuo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux && "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || exit 2
[[ "${GITHUB_REPOSITORY:-}" == SingleTuber/dj-wunschportal && "${GITHUB_REF:-}" == refs/heads/feat/deploy-01-produktivfaehigkeit ]] || exit 2
[[ -z "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" && "$(docker context show)" == default ]] || exit 2
cd -- "$(dirname -- "$0")/.."
while IFS='=' read -r name _; do [[ "$name" != TRIVY_* ]] || unset "$name"; done < <(env)
tmp="$(mktemp -d "${RUNNER_TEMP}/mwp-trivy-XXXXXXXX")"
cleanup(){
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
# One vulnerability DB revision for every target. Record hash and metadata before and after.
"$tmp/trivy" image --cache-dir "$tmp/cache" --download-db-only --no-progress
test -s "$tmp/cache/db/trivy.db"
test -s "$tmp/cache/db/metadata.json"
sha256sum "$tmp/cache/db/trivy.db" "$tmp/cache/db/metadata.json" > "$tmp/db.sha256"
cat "$tmp/db.sha256"
node -e 'const m=require(process.argv[1]);if(!m.UpdatedAt||!m.Version||!Number.isFinite(Date.parse(m.UpdatedAt)))process.exit(1);console.log("MWP_TRIVY_DB_METADATA="+JSON.stringify({Version:m.Version,UpdatedAt:m.UpdatedAt,NextUpdate:m.NextUpdate}));' "$tmp/cache/db/metadata.json"
status=0
for service in core gateway admin; do
  image="mwp-ci-candidate-${service}:${GITHUB_SHA}"
  if ! [[ -s "$RUNNER_TEMP/mwp-candidate-$GITHUB_SHA/$service.id" ]]; then echo "MWP_IMAGE_SCAN_${service}=MISSING";status=1;continue;fi
  id="$(cat "$RUNNER_TEMP/mwp-candidate-$GITHUB_SHA/$service.id")"
  if ! [[ "$id" =~ ^sha256:[a-f0-9]{64}$ ]] || ! [[ "$(docker image inspect --format '{{.Id}}' "$image")" == "$id" ]]; then echo "MWP_IMAGE_SCAN_${service}=IDENTITY_MISMATCH";status=1;continue;fi
  # The exact candidate ID is verified both before the scan and inside the scan report.
  if ! "$tmp/trivy" image --image-src docker --cache-dir "$tmp/cache" --skip-db-update --list-all-pkgs --scanners vuln,secret --severity UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL --ignorefile /dev/null --no-progress --format json --output "$tmp/$service.json" --exit-code 0 "$image"; then
    echo "MWP_IMAGE_SCAN_${service}=ERROR"; status=1; continue
  fi
  if ! node scripts/verify-image-scan.mjs "$tmp/$service.json" "$service" "$id"; then status=1; fi
  sha256sum --check "$tmp/db.sha256" || status=1
done
if [[ "$status" == 0 ]]; then echo "MWP_IMAGE_SCAN=PASS"; else echo "MWP_IMAGE_SCAN=FAIL"; fi
exit "$status"
