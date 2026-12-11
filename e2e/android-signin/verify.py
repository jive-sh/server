from pathlib import Path
import json,hashlib,xml.etree.ElementTree as E
payloads=json.loads(Path("payloads.json").read_text())
rows=[]
for p in payloads:
 id=p["data"]["requestId"]; case=id.rsplit("-",1)[1]
 def texts(role):
  return [a.attrib for a in E.parse(f"{case}-{role}.xml").iter("node")]
 collapsed=texts("collapsed"); expanded=texts("expanded"); landing=texts("landing")
 assert any(a["resource-id"]=="android:id/text" and a["text"].startswith(p["body"].split("\n")[0]) for a in collapsed)
 assert any(a["resource-id"]=="android:id/big_text" and a["text"]==p["body"] for a in expanded)
 visible={a["text"] or a["content-desc"] for a in landing}
 assert {"Approve Sign-In?","asked by","Fixture workstation · key sample-blue-key","192.0.2.7"} <= visible
 expected={"typical":"systemd › synthetic-worker","long":"systemd › synthetic-render-integration-supervisor › synthetic-notification-verification-worker-with-long-executable-name","empty":"unknown"}[case]
 assert expected in visible
 assert f"fixtureId={id}" in Path("push-"+case+".log").read_text()
 rows.append({"requestId":id,"approvalPageCaller":expected,"sha256":{s:hashlib.sha256(Path(f"{case}-{s}.png").read_bytes()).hexdigest() for s in ["collapsed","expanded","landing"]}})
print(json.dumps(rows,indent=2))
