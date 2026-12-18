#!/bin/bash
set -euo pipefail
name=$1
index=$2

  adb shell cmd statusbar collapse
  adb shell input keyevent KEYCODE_HOME
  adb shell am instrument -w -e fixtureIndex "$index" fixture.jive.notifications/.PushTest >"push-$name.log"
  grep -Fq "fixtureId=fixture-signin-$name" "push-$name.log"
  adb shell cmd statusbar expand-notifications
  sleep 1
python3 inspect-ui.py "$name-first" >"$name-first.txt"
if grep -Fq 'android:id/big_text' "$name-first.txt"; then
  cp "$name-first.png" "$name-expanded.png"
  cp "$name-first.xml" "$name-expanded.xml"
  python3 tap-ui.py "$name-first.xml" Collapse content-desc
  sleep 1
  python3 inspect-ui.py "$name-collapsed" >"$name-collapsed.txt"
  current="$name-collapsed"
else
  cp "$name-first.png" "$name-collapsed.png"
  cp "$name-first.xml" "$name-collapsed.xml"
  cp "$name-first.txt" "$name-collapsed.txt"
  python3 tap-ui.py "$name-first.xml" Expand content-desc
  sleep 1
  python3 inspect-ui.py "$name-expanded" >"$name-expanded.txt"
  current="$name-expanded"
fi
# Android shows the first line in the collapsed notification.
jq -r '.body | split("\n")[0]' "fixture-$name.json" | grep -Ff - <(grep '^android:id/text ' "$name-collapsed.txt")
python3 tap-ui.py "$current.xml" 'Approve Sign-In?' text
sleep 4
python3 inspect-ui.py "$name-landing" >"$name-landing.txt"
cat "$name-landing.txt" |head -30
