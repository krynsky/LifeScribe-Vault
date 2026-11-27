#!/bin/bash
# Usage: macos-launch-check.sh open|direct
# Launches the installed app, waits, then checks the process is alive and
# has a window. Writes screenshot / sample / logs to ./diag. Exit 1 on failure.
set -u
MODE=$1
# macOS has no `timeout`; perl alarm gives every external call a hard limit.
tmo() { local t=$1; shift; perl -e 'alarm shift; exec @ARGV' "$t" "$@"; }
APP="/Applications/LifeScribe Vault.app"
BIN="$APP/Contents/MacOS/lifescribe-vault-v2"
mkdir -p diag
pkill -x lifescribe-vault-v2 2>/dev/null; sleep 2

if [ "$MODE" != direct ]; then
  tmo 30 open "$APP"
  echo "open exit: $?"
else
  "$BIN" > "diag/$MODE-stdout.log" 2> "diag/$MODE-stderr.log" &
fi

cat > /tmp/windows.swift <<'SWIFT'
import Cocoa
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
var n = 0
for w in list {
  if (w[kCGWindowOwnerName as String] as? String ?? "").contains("LifeScribe") {
    let b = w[kCGWindowBounds as String] ?? ""
    print("window: \(w[kCGWindowName as String] ?? "") bounds=\(b) layer=\(w[kCGWindowLayer as String] ?? "")")
    n += 1
  }
}
print("count=\(n)")
SWIFT

ALIVE=0; WINDOWS=0
for i in $(seq 1 12); do
  sleep 5
  if pgrep -x lifescribe-vault-v2 >/dev/null; then ALIVE=1; else ALIVE=0; fi
  OUT=$(tmo 60 swift /tmp/windows.swift 2>&1)
  WINDOWS=$(echo "$OUT" | sed -n 's/^count=//p')
  echo "t=$((i*5))s alive=$ALIVE windows=${WINDOWS:-?}"
  [ "$ALIVE" = 1 ] && [ "${WINDOWS:-0}" -gt 0 ] && break
done
echo "$OUT" | tee "diag/$MODE-windows.txt"

tmo 20 screencapture -x "diag/$MODE-screen.png" || true
PID=$(pgrep -x lifescribe-vault-v2 | head -1)
if [ -n "$PID" ]; then
  ps -o pid,stat,%cpu,rss,etime,command -p "$PID" | tee "diag/$MODE-ps.txt"
  tmo 30 sample "$PID" 5 -file "diag/$MODE-sample.txt" || true
else
  echo "process not running"
fi
ls ~/Library/Logs/DiagnosticReports 2>/dev/null | grep -i lifescribe | tee "diag/$MODE-crashes.txt"
cp ~/Library/Logs/DiagnosticReports/*ifescribe* diag/ 2>/dev/null || true
tmo 60 log show --last 3m --style compact --predicate 'process == "lifescribe-vault-v2" OR process == "syspolicyd" OR process == "amfid" OR eventMessage CONTAINS "LifeScribe"' > "diag/$MODE-oslog.txt" 2>&1 || true
pkill -x lifescribe-vault-v2 2>/dev/null

if [ "$ALIVE" = 1 ] && [ "${WINDOWS:-0}" -gt 0 ]; then
  echo "PASS ($MODE): running with window"; exit 0
fi
echo "FAIL ($MODE): alive=$ALIVE windows=${WINDOWS:-0}"; exit 1
