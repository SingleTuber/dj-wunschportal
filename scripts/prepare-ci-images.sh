#!/usr/bin/env bash
# Build exactly once per service, only on the authorized disposable CI runner.
set -Eeuo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux && "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ && "${GITHUB_REPOSITORY:-}" == SingleTuber/dj-wunschportal && "${GITHUB_REF:-}" == refs/heads/feat/deploy-01-produktivfaehigkeit ]] || exit 2
[[ -z "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" && "$(docker context show)" == default && -z "$(docker ps -aq)" ]] || exit 2
cd -- "$(dirname -- "$0")/.."
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
umask 077
dir="$RUNNER_TEMP/mwp-candidate-$GITHUB_SHA"
mkdir -- "$dir"
for service in core gateway admin; do
  tag="mwp-ci-candidate-$service:$GITHUB_SHA"
  docker build --platform linux/amd64 --target "$service" --tag "$tag" .
  docker image inspect "$tag" | node --input-type=module -e '
import fs from "node:fs"; import assert from "node:assert/strict";
const [im]=JSON.parse(fs.readFileSync(0));assert.equal(im.Os,"linux");assert.equal(im.Architecture,"amd64");
assert.match(im.Id,/^sha256:[a-f0-9]{64}$/);assert(im.RootFS.Layers.length>0);
console.log(im.Id);
' > "$dir/$service.id"
  echo "MWP_CANDIDATE_$service=$(cat "$dir/$service.id")"
done
