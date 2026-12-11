#!/usr/bin/env bash
set -euo pipefail
src="$PWD/e2e/android-signin"
bun install --frozen-lockfile
git init -q cli
git -C cli fetch -q --depth=1 https://github.com/jive-sh/jive.git 5e48317906b063cf23f23dfc0b1795958edf6530
git -C cli checkout -q --detach FETCH_HEAD
cd cli
bun install --frozen-lockfile
cp "$src/collect.ts.in" collect.ts
# Give the processes identifiable executable files. Keep each parent alive while
# the pinned CLI reads /proc, and exclude the Actions runner's own ancestors.
bin=$(mktemp -d)
cp /bin/bash "$bin/systemd"
cp /bin/bash "$bin/synthetic-render-integration-supervisor"
cp "$(command -v bun)" "$bin/synthetic-worker"
cp "$bin/synthetic-worker" "$bin/synthetic-notification-verification-worker-with-long-executable-name"
"$bin/systemd" -c '"$1" collect.ts; exit $?' _ "$bin/synthetic-worker" > "$src/caller-typical.json"
"$bin/systemd" -c '"$1" -c "$2" _ "$3"; exit $?' _ "$bin/synthetic-render-integration-supervisor" '"$1" collect.ts; exit $?' "$bin/synthetic-notification-verification-worker-with-long-executable-name" > "$src/caller-long.json"
bun collect.ts empty > "$src/caller-empty.json"
cd "$src"
bun render.ts
jq -s '.' fixture-{typical,long,empty}.json > payloads.json
if grep -Fq FAKE_FIXTURE payloads.json; then exit 1; fi
cd ../../phone
git apply "$src/request-fixture.patch"
cp "$src/requests.json" .
bun install --frozen-lockfile
bunx expo export --platform android --output-dir "$src/fixture-update"
cd "$src"
curl --retry 3 -fsSL https://expo.dev/artifacts/eas/W4wQLU8hd1LWAMpW8qmi_AYSG_WxHIXJD3mXYittqSY.apk -o jive.apk
echo 'a347553c70e1ba25bc694e5c0b406eada30801a786184f31ed34acad73144a3e  jive.apk' | sha256sum -c -
python3 package-fixture.py
buildtools=$(ls -d "$ANDROID_HOME"/build-tools/[0-9]* | sort -V | tail -1)
androidjar="$ANDROID_HOME/platforms/android-35/android.jar"
openssl req -x509 -newkey rsa:2048 -nodes -subj '/CN=CI synthetic fixture' -keyout fixture-key.pem -out fixture-cert.pem
openssl pkcs8 -topk8 -nocrypt -in fixture-key.pem -outform DER -out fixture-key.der
sign() {
  "$buildtools/zipalign" -P 16 -f 4 unsigned.apk aligned.apk
  "$buildtools/apksigner" sign --key "$src/fixture-key.der" --cert "$src/fixture-cert.pem" --out "$1" aligned.apk
}
sign fixture.apk
cd instrumentation
mkdir -p classes assets
cp ../payloads.json assets
curl --retry 3 -fsSL https://dl.google.com/dl/android/maven2/com/google/firebase/firebase-messaging/25.0.1/firebase-messaging-25.0.1.aar -o firebase.aar
unzip -p firebase.aar classes.jar > firebase.jar
javac --release 11 -cp "$androidjar:firebase.jar" -d classes PushTest.java
"$buildtools/d8" --min-api 28 --lib "$androidjar" --classpath firebase.jar --output . classes/fixture/jive/notifications/*.class
"$buildtools/aapt" package -f -M AndroidManifest.xml -I "$androidjar" -A assets -F unsigned.apk
"$buildtools/aapt" add unsigned.apk classes.dex
sign test.apk
