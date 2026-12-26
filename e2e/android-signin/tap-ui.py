import sys,subprocess,re,xml.etree.ElementTree as E
filename,match,key=sys.argv[1:]
for node in E.parse(filename).iter('node'):
 if node.get(key,'').endswith(match):
  x,y,r,b=map(int,re.findall(r'\d+',node.get('bounds')))
  subprocess.run(['adb','shell','input','tap',str((x+r)//2),str((y+b)//2)],check=True)
  break
else: raise ValueError(match)
