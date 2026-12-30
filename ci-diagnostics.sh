#!/bin/bash
set -uo pipefail
jive-backend-convex cicd audit && git diff --exit-code convex/_generated
result=$?
if [[ $result != 0 ]]; then
  bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig convex test >/dev/null
  echo BEGINFORMAT
  git diff --no-color -- convex test | gzip | base64
  echo ENDFORMAT
fi
exit "$result"
