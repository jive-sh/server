from hashlib import sha256
import json
from pathlib import Path
import re
import xml.etree.ElementTree as ET


def nodes(case, state):
    xml = Path(f"{case}-{state}.xml").read_bytes()
    assert b"FAKE_FIXTURE" not in xml
    return [node.attrib for node in ET.fromstring(xml).iter("node")]


def text_view(tree, resource):
    return next(node for node in tree if node["resource-id"] == f"android:id/{resource}")


chains = {
    "typical": ["systemd", "synthetic-worker"],
    "long": ["systemd", "synthetic-render-integration-supervisor",
             "synthetic-notification-verification-worker-with-long-executable-name"],
    "empty": [],
}
rows = {}
for payload in json.loads(Path("payloads.json").read_text()):
    request_id = payload["data"]["requestId"]
    case = request_id.removeprefix("fixture-signin-")
    chain = chains[case]
    direct = chain[-1] if chain else "unknown"
    collapsed = text_view(nodes(case, "collapsed"), "text")
    expanded = text_view(nodes(case, "expanded"), "big_text")
    assert collapsed["text"].startswith(f"asked by: {direct}"), collapsed
    assert expanded["text"] == payload["body"], expanded
    if case == "empty":
        assert {"asked by: unknown", "request: machine-key sign-in", "jive version: 0.19.0"} <= set(expanded["text"].splitlines())
    assert "FAKE_FIXTURE" not in payload["body"]
    left, top, right, bottom = map(int, re.findall(r"\d+", expanded["bounds"]))
    landing = nodes(case, "landing")
    visible = {node["text"] or node["content-desc"] for node in landing}
    assert {"Approve Sign-In?", "asked by", "Fixture workstation · key sample-blue-key",
            "192.0.2.7", " › ".join(chain) or "unknown"} <= visible, visible
    assert f"fixtureId={request_id}" in Path(f"push-{case}.log").read_text()
    rows[case] = {
        "requestId": request_id, "directCaller": direct, "expandedHeightPx": bottom - top,
        "sha256": {state: sha256(Path(f"{case}-{state}.png").read_bytes()).hexdigest()
                   for state in ("collapsed", "expanded", "landing")},
    }

# The two bodies have identical explicit line counts. The additional layout height
# must come from wrapping the longer caller names at the same display width.
assert set(rows) == set(chains)
assert rows["long"]["expandedHeightPx"] > rows["typical"]["expandedHeightPx"], rows
print(json.dumps(rows, indent=2))
