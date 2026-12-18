#!/usr/bin/env bash
set -euo pipefail
cd e2e/android-signin
trap 'adb logcat -d -s ReactNativeJS:E AndroidRuntime:E ExpoUpdates:E > app-errors.log' EXIT
adb shell cmd connectivity airplane-mode enable
adb shell svc wifi disable
adb shell svc data disable
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell settings put global heads_up_notifications_enabled 0
adb install --no-incremental -r fixture.apk
adb install --no-incremental -r instrumentation/test.apk
# Block OTA and backend traffic on every emulator interface before the first
# launch. A downloaded update replaces the bundle containing synthetic requests.
app_uid=$(adb shell cmd package list packages -U sh.jive.app | tr -d '\r' | sed -n 's/^package:sh\.jive\.app uid:\([0-9]\+\)$/\1/p')
[[ "$app_uid" =~ ^[0-9]+$ ]]
for firewall in iptables ip6tables; do
  adb shell su 0 "$firewall" -w -I OUTPUT 1 -m owner --uid-owner "$app_uid" -j REJECT
  adb shell su 0 "$firewall" -w -C OUTPUT -m owner --uid-owner "$app_uid" -j REJECT
done
adb shell pm grant sh.jive.app android.permission.POST_NOTIFICATIONS
adb shell am start -W -n sh.jive.app/.MainActivity
sleep 5
for fixtureCase in 'typical 0' 'long 1' 'empty 2'; do
  bash capture-case.sh $fixtureCase
done
python3 verify.py > results.json
