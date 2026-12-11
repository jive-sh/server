"""Select the preview project before delegating to the package's Convex CI hook."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlencode
from urllib.request import urlopen

command = sys.argv[1]
arguments = ["jive-backend-convex", "cicd", command]
if command == "deploy":
    # Use the repository's patched client-package publisher.
    arguments = ["bun", "node_modules/jive-abstract-backend-convex/src/entrypoints/jive-backend-convex.ts", "cicd", command]

if os.environ.get("GITHUB_EVENT_NAME") != "pull_request":
    os.execvp(arguments[0], arguments)

event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
pr = event["pull_request"]
if pr["head"]["repo"]["full_name"] != "jive-sh/server":
    if command in ("deploy-plan", "deploy"):
        sys.exit("Only same-repository changes can deploy a paired preview.")
    os.execvp(arguments[0], arguments)

if command in ("deploy-plan", "deploy") and os.environ["JIVE_DEPLOY_ENVIRONMENT"] != "Preview":
    sys.exit("A pull request may only target Preview.")

path = Path("package.json")
original = path.read_bytes()
package = json.loads(original)
config = package["jive"]["cicd"]
config["deploy"].update(branches={}, previews=True)
config["requiredSecrets"] = ["CONVEX_TEAM_ACCESS_TOKEN", "NPM_TOKEN"]
backend = package["jive"]["backend-convex"]
backend["project"] = "jive-server-previews"
variables = {
    "CONNECTION_KEY": {"generateOnce": {"type": "randomBytes", "bytes": 32, "prefix": "1:"}},
    # Convex requires every variable referenced by auth.config.ts before it accepts the push.
    "GITHUB_ACTIONS_JWKS": {"value": "https://token.actions.githubusercontent.com/.well-known/jwks"},
}
backend["environments"] = {"Preview": {"environmentVariables": variables, "customDomains": []}}
if command in ("deploy-plan", "deploy"):
    query = urlencode({"head": "jive-sh:" + pr["head"]["ref"], "state": "open"})
    with urlopen("https://api.github.com/repos/jive-sh/app/pulls?" + query, timeout=30) as response:
        matches = [p for p in json.load(response) if p["head"]["repo"]["full_name"] == "jive-sh/app"]
    if not matches and command == "deploy-plan":
        print('{"deploy":false}')
        sys.exit(0)
    if len(matches) != 1:
        sys.exit("Open one jive-sh/app PR with the same branch name, then rerun this preview.")
    app = matches[0]
    sha = app["head"]["sha"]
    if not re.fullmatch("[0-9a-f]{40}", sha):
        sys.exit("Invalid paired app commit")
    domain = f"jive-sh--pr-{int(app['number'])}-{sha[:8]}.expo.app"
    variables["WEBSITE_DOMAIN"] = {"value": domain}
    print(f"Paired app preview: https://{domain}", file=sys.stderr, flush=True)

env = os.environ.copy()
env.pop("CONVEX_DEPLOY_KEY", None)
if token := env.pop("JIVE_PREVIEW_TEAM_TOKEN", None):
    env["CONVEX_TEAM_ACCESS_TOKEN"] = token
try:
    path.write_text(json.dumps(package))
    sys.exit(subprocess.run(arguments, env=env).returncode)
finally:
    path.write_bytes(original)
