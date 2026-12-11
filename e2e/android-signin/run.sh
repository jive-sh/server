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
adb shell pm grant sh.jive.app android.permission.POST_NOTIFICATIONS
adb shell am start -W -n sh.jive.app/.MainActivity
sleep 5
for fixtureCase in 'typical 0' 'long 1' 'empty 2'; do
  bash capture-case.sh $fixtureCase
done
python3 verify.py > results.json
