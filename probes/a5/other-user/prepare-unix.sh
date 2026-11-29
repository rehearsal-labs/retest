#!/usr/bin/env bash
# Makes a second user of this machine, probeother, who owns nothing of the run and is in none of its groups, and a
# folder that user can read holding node, the attempt and playwright-core. A failure here leaves the probes running
# without the other user; each cell then says so.
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"

fail() {
  echo "other user not prepared: $1"
  echo "PROBE_OTHER_USER=0" >> "$GITHUB_ENV"
  echo "PROBE_OTHER_ERROR=$1" >> "$GITHUB_ENV"
  exit 0
}

if [ "$(uname)" = Darwin ]; then
  target=/Users/Shared/a5-other
  sudo dscl . -create /Users/probeother || fail "dscl create"
  sudo dscl . -create /Users/probeother UserShell /bin/bash
  sudo dscl . -create /Users/probeother UniqueID 5501
  sudo dscl . -create /Users/probeother PrimaryGroupID -2
  sudo dscl . -create /Users/probeother NFSHomeDirectory /var/empty
else
  target=/opt/a5-other
  sudo useradd --no-create-home --user-group --shell /bin/bash probeother || fail "useradd"
fi

sudo rm -rf "$target"
sudo mkdir -p "$target/node_modules" || fail "mkdir"
sudo cp "$(command -v node)" "$target/node" || fail "copy node"
sudo cp "$here/other-user/attempt.ts" "$target/attempt.ts" || fail "copy attempt"
sudo cp -R "$here/node_modules/playwright-core" "$target/node_modules/playwright-core" || fail "copy playwright-core"
echo '{ "type": "module" }' | sudo tee "$target/package.json" > /dev/null
sudo chmod -R a+rX "$target"

check="$(cd / && sudo -n -u probeother "$target/node" "$target/attempt.ts" "$(printf '{"kind":"whoami"}' | base64)" 2>&1)"
echo "check: $check"
case "$check" in
  *'"user":"probeother"'*) ;;
  *) fail "the other user could not run node" ;;
esac
echo "id of the other user: $(id probeother)"
echo "id of the run: $(id)"
echo "PROBE_OTHER_USER=1" >> "$GITHUB_ENV"
echo "PROBE_OTHER_DIR=$target" >> "$GITHUB_ENV"
