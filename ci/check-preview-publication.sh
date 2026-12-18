#!/usr/bin/env bash
set -euo pipefail
sha=$(jq -er '.pull_request.head.sha | select(test("^[0-9a-f]{40}$"))' "$GITHUB_EVENT_PATH")
jq -e --arg sha "$sha" '.event.type == "PULL_REQUEST" and .sourceCommitSha == $sha' <<< "$JIVE_PIPELINE_CONTEXT" >/dev/null
registry=https://registry.npmjs.org/@jive-sh/server-client
manifest=$(mktemp)
trap 'rm -f "$manifest"' EXIT
# npm may acknowledge publication before readers can resolve the new tag.
for delay in 0 5 15 30 60 120; do
  sleep "$delay"
  status=$(curl -sS --max-time 15 -o "$manifest" -w '%{http_code}' "$registry/preview-${sha:0:8}")
  if [[ $status == 200 ]]; then break; fi
  if [[ $status != 404 ]]; then echo "Preview registry returned HTTP $status" >&2; exit 1; fi
done
if [[ $status != 200 ]]; then
  message="Preview blocked. The published server client for $sha is still unavailable."
  echo "::error::$message"
  echo "$message" >> "$GITHUB_STEP_SUMMARY"
  exit 1
fi
tarball=$(jq -er --arg prefix "$registry/-/server-client-" '.dist.tarball | select(startswith($prefix))' "$manifest")
curl -fsS --max-time 30 "$tarball" | tar -xzO package/index.js |
  sed -n 's/^export const deployment = \(.*\);$/\1/p' |
  jq -se --arg sha "$sha" 'length == 1 and .[0].environment == "Preview" and .[0].sourceCommitSha == $sha' >/dev/null
echo "Published preview client for server commit $sha." >> "$GITHUB_STEP_SUMMARY"
