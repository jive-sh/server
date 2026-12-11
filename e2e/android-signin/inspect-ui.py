from pathlib import Path
import subprocess,sys
import xml.etree.ElementTree as E
label=sys.argv[1]
import time,uuid
remote="/sdcard/fixture-"+uuid.uuid4().hex+".xml"
data = None
for attempt in range(5):
 result=subprocess.run(['adb','shell','uiautomator','dump',remote],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
 if b"dumped to:" in result.stdout:
  data=subprocess.check_output(['adb','exec-out','cat',remote])
  attrs=[node.attrib for node in E.fromstring(data).iter("node")]
  if not label.endswith("-landing") or any("asked by" in (node.get("text"),node.get("content-desc")) for node in attrs): break
 time.sleep(1)
else:
 if data: Path(label+".xml").write_bytes(data)
 with open(label+".png","wb") as out: subprocess.run(["adb","exec-out","screencap","-p"],stdout=out,check=True)
 raise RuntimeError("No fresh "+label+" view")
Path(label+'.xml').write_bytes(data)
with open(label+'.png','wb') as out: subprocess.run(['adb','exec-out','screencap','-p'],stdout=out,check=True)
for node in E.fromstring(data).iter('node'):
 a=node.attrib
 if a['text'] or a['content-desc'] or any(x in a['resource-id'] for x in ('expand_button','notification_stack','status_bar_latest_event_content')):
  print(a['resource-id'],repr(a['text'] or a['content-desc']),a['bounds'])
