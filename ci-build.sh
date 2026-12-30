#!/bin/bash
set -uo pipefail
bun real-index.ts
smoke=$?
rm real-index.ts
jive-backend-convex cicd build
result=$?
git diff --no-color -- convex/_generated
bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig convex test >/dev/null || exit 1
echo BEGINFORMAT
git diff --no-color -- convex test | gzip | base64
echo ENDFORMAT
git diff --exit-code --quiet -- convex test || exit 1
exit $((result + smoke))
