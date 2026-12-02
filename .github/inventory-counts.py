import base64
import concurrent.futures
import datetime
import json
import os
import subprocess
import urllib.request
import urllib.error
import collections

host = "https://adventurous-viper-740.convex.cloud"
raw_key = os.environ.pop("CONVEX_TEAM_ACCESS_TOKEN", "")
key = raw_key.strip()
failures = collections.Counter()
if not key:
    raise SystemExit("The existing Convex team access credential is unavailable.")

shared = ["accountAdmission", "connections", "connectionUses", "grants"]
device = [*shared, "deviceSignIns"]
npm = [*device, "packages", "provisioningClaims", "packageReservations"]
expected = {
    "": ["organizationSnapshots", "publicPackageNames", "feedbackPosts", "feedbackComments", "feedbackVotes",
        "feedbackActivity", "organizationCreations", "accounts", "usernames", "passkeys", "webAuthnChallenges",
        "sessions", "linkedDevices", "deviceEvents", "pipelineSessions", "signInRequests", "machines",
        "approvalDevices", "organizationMemberships", "organizations", "connectorOAuthRequests",
        "connectionRequests", "codeRepositories", "resourceImplementations"],
    "accountKeys": ["workerSigningKeys", "sshKeys", "convexServerCredentials", "npmConnections", "signingPasskeys"],
    "gitHostGithub": device, "packageRegistryNpm": npm, "npmConnector": npm,
    "staticSiteHostGithubPages": device, "backendHostConvex": shared,
    "taskBoardJira": shared, "domainHostCloudflare": device,
    "computeDigitalOcean": [*shared, "workers", "_storage"],
}

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

opener = urllib.request.build_opener(NoRedirect())
def post(path, payload):
    body = json.dumps(payload).encode()
    request = urllib.request.Request(host + path, data=body, headers={
        "Authorization": "Convex " + key, "Content-Type": "application/json", "Convex-Client": "npm-1.48.0",
    })
    try:
        with opener.open(request, timeout=12) as response:
            answer = json.load(response)
    except urllib.error.HTTPError as error:
        failures[path + " http " + str(error.code)] += 1
        raise
    except Exception as error:
        failures[path + " " + type(error).__name__] += 1
        raise
    if answer.get("status") != "success":
        failures[path + " refused"] += 1
        raise ValueError("read refused")
    return answer["value"]

def system(path, args, component=""):
    return post("/api/function", {"path": path, "args": args, "format": "convex_encoded_json", "componentPath": component})

def inline(body, component_id=None):
    payload = {
        "adminKey": key,
        "args": {},
        "format": "convex_encoded_json",
        "bundle": {"path": "testQuery.js", "source":
            'import { query } from "convex:/_system/repl/wrappers.js";\n'
            + "export default query({ handler: async (ctx) => {" + body + "} });"},
    }
    if component_id:
        payload["componentId"] = component_id
    return post("/api/run_test_function", payload)

def scope_tables(component):
    names = set(expected.get(component, []))
    cursor = None
    for _ in range(8):
        result = system("_system/cli/tables", {"paginationOpts": {"cursor": cursor, "numItems": 100}}, component)
        names.update(row["name"] for row in result["page"])
        if result["isDone"]:
            return sorted(names)
        cursor = result["continueCursor"]
    raise ValueError("table listing exceeded bound")

def count_table(pair):
    component, name = pair
    try:
        value = system("_system/cli/tableSize:default", {"tableName": name}, component)
        if type(value) is int and value >= 0:
            return value
    except Exception:
        pass
    return None

try:
    components = system("_system/frontend/components:list", {})
    component_ids = {row["path"]: row["id"] for row in components if row.get("path")}
except Exception:
    component_ids = {}
table_listing_complete = True
tables = {}
for scope in [*expected, *sorted(set(component_ids) - set(expected))]:
    try:
        tables[scope] = scope_tables(scope)
    except Exception:
        tables[scope] = sorted(expected.get(scope, []))
        table_listing_complete = False
pairs = [(scope, table) for scope, names in tables.items() for table in names]
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
    values = dict(zip(pairs, executor.map(count_table, pairs)))
for scope, names in tables.items():
    for name in names:
        if values[scope, name] is not None or (scope and scope not in component_ids):
            continue
        if name.startswith("_"):
            continue
        try:
            value = inline("return (await ctx.db.query(" + json.dumps(name) + ").collect()).length;", component_ids.get(scope))
            if type(value) is int and value >= 0:
                values[scope, name] = value
        except Exception:
            pass
def cli(body, component=""):
    command = ["node", "node_modules/convex/bin/main.js", "run",
               "--codegen", "disable", "--typecheck", "disable", "--inline-query", body]
    if component:
        command.extend(["--component", component])
    try:
        result = subprocess.run(command, env={**os.environ, "CONVEX_DEPLOY_KEY": key, "CI": "true"},
                                capture_output=True, text=True, timeout=26)
        if result.returncode == 0:
            return json.loads(result.stdout)
        text = result.stderr
        for phrase in ("401 Unauthorized", "403 Forbidden", "404 Not Found", "Component", "not supported", "MissingAccessToken"):
            if phrase in text:
                failures["cli " + phrase] += 1
        failures["cli exit " + str(result.returncode)] += 1
    except Exception as error:
        failures["cli " + type(error).__name__] += 1
    return None

def count_scope_through_cli(scope, names):
    missing = [name for name in names if values[scope, name] is None]
    if not missing:
        return
    fields = [
        json.dumps(name) + ": (await ctx.db." + ("system." if name.startswith("_") else "")
        + "query(" + json.dumps(name) + ").collect()).length"
        for name in missing
    ]
    counts = cli("return {" + ",".join(fields) + "};", scope)
    if type(counts) is dict:
        for name, value in counts.items():
            if name in missing and type(value) is int and value >= 0:
                values[scope, name] = value

socket_aggregates = {}
try:
    observed = subprocess.run(["bun", ".github/inventory-socket.ts"],
        input=json.dumps(tables), capture_output=True, text=True, timeout=105,
        env={**os.environ, "CONVEX_TEAM_ACCESS_TOKEN": key})
    if observed.returncode != 0:
        failures["socket exit " + str(observed.returncode)] += 1
    else:
        socket = json.loads(observed.stdout)
        socket_aggregates = socket["aggregates"]
        if socket["mountedComponents"]:
            component_ids.update({name: None for name in socket["mountedComponents"]})
            table_listing_complete = not socket["diagnostics"].get("incomplete table listing")
        for diagnostic, count in socket["diagnostics"].items():
            failures[diagnostic] += count
        for namespace, counts in socket["counts"].items():
            scope = "" if namespace == "root" else namespace
            for name, count in counts.items():
                if type(count) is int and count >= 0:
                    tables.setdefault(scope, [])
                    if name not in tables[scope]:
                        tables[scope].append(name)
                    values[scope, name] = count
except Exception as error:
    failures["socket " + type(error).__name__] += 1
if key.startswith("prod:") and not any(value is not None for value in values.values()):
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
        list(executor.map(lambda entry: count_scope_through_cli(*entry), tables.items()))

aggregates = {}
aggregate_query = """
        const memberships = await ctx.db.query("organizationMemberships").collect();
        const organizations = await ctx.db.query("organizations").collect();
        const snapshots = await ctx.db.query("organizationSnapshots").collect();
        const packages = await ctx.db.query("publicPackageNames").collect();
        const workflowSnapshots = snapshots.flatMap(row => row.workflows ? [row.workflows] : []);
        const readable = workflowSnapshots.filter(row => row.value.status === "read");
        return {
            ownerMemberships: memberships.filter(row => row.role === "owner").length,
            memberMemberships: memberships.filter(row => row.role === "member").length,
            organizationsInitialized: organizations.filter(row => row.membershipsInitialized).length,
            managedTargets: organizations.filter(row => row.convexServer?.hosting === "managed").length,
            selfHostedTargets: organizations.filter(row => row.convexServer?.hosting === "selfHosted").length,
            workflowSnapshots: workflowSnapshots.length,
            workflowSnapshotsReadable: readable.length,
            workflowsInSnapshots: readable.reduce((count,row) => count + row.value.workflows.length, 0),
            bindingsInSnapshots: readable.reduce((count,row) => count + (row.value.resourceBindings?.length ?? 0), 0),
            workflowPackages: packages.filter(row => row.kind === "workflow").length,
            connectorPackages: packages.filter(row => row.kind === "connector").length,
            workflowPackagesReady: packages.filter(row => row.kind === "workflow" && row.workflowMetadata?.value.status === "ready").length
        };
    """
try:
    try:
        aggregates = inline(aggregate_query)
    except Exception:
        aggregates = cli(aggregate_query) if key.startswith("prod:") else {}
    if type(aggregates) is not dict or not all(type(value) is int for value in aggregates.values()):
        aggregates = {}
except Exception:
    pass

receipt = {
    "sampledAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "tableListingComplete": table_listing_complete,
    "componentListingComplete": bool(component_ids),
    "mountedComponents": sorted(component_ids),
    "counts": {scope or "root": {table: values[scope, table] for table in names} for scope, names in tables.items()},
    "aggregates": {**socket_aggregates, **aggregates},
    "diagnostics": dict(failures),
}
ciphertext = subprocess.run(
    ["openssl", "cms", "-encrypt", "-binary", "-aes-256-cbc", "-outform", "DER", ".github/inventory-recipient.pem"],
    input=json.dumps(receipt).encode(), stdout=subprocess.PIPE, check=True
).stdout
print("COUNT_RECEIPT=" + base64.b64encode(ciphertext).decode())
