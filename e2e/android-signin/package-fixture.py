from pathlib import Path
from zipfile import ZipFile,ZIP_STORED
import json, subprocess
bundle=Path('fixture-update')/json.loads(Path('fixture-update/metadata.json').read_text())['fileMetadata']['android']['bundle']
with ZipFile('jive.apk') as src,ZipFile('unsigned.apk','w') as dest:
 for info in src.infolist():
  if info.filename.upper().startswith('META-INF/') and info.filename.split('.')[-1] in ['RSA','EC','SF','MF']: continue
  dest.writestr(info, bundle.read_bytes() if info.filename=='assets/index.android.bundle' else src.read(info))
