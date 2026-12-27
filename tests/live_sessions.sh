#!/usr/bin/env bash
# Live gate for #2539: two agent sessions drive the same Helium at once through the wrapper.
# Each must keep its own tab (one session's new_tab never moves the other's current tab), and
# neither may bring a tab to the front on Alex's screen. Uses test slot names only.
#   tests/live_sessions.sh            # Alex's Helium (default profile, 9222)
#   BU_PROFILE=jobs tests/live_sessions.sh
set -u
W=/home/alexhillman/andy/scripts/browser-harness
A=test2539a-$$; B=test2539b-$$
URL_A="data:text/html,<title>session-A</title><h1>A</h1>"
URL_B="data:text/html,<title>session-B</title><h1>B</h1>"
fails=0
run() { local slot=$1; shift; env -u CLAUDE_CODE_SESSION_ID JFDI_SLOT="$slot" "$W" "$@"; }
check() { if [ "$2" = "$3" ]; then echo "PASS $1 ($2)"; else echo "FAIL $1: got '$2', want '$3'"; fails=$((fails+1)); fi; }

# The tab Alex has in front: the one page whose document is visible. Read-only, 3s cap per tab.
FRONT_JS='
const out = [];
for (const t of await list_tabs(false)) {
  if (!/^https?:/.test(t.url)) continue;
  const v = await Promise.race([js("document.visibilityState", t.targetId).catch(() => "err"), wait(3).then(() => "timeout")]);
  if (v === "visible") out.push(t.targetId);
}
console.log(out.sort().join(",") || "none");'

front_before=$(printf '%s' "$FRONT_JS" | run "$A-probe")

tab_a=$(printf 'console.log(await new_tab(%s))' "'$URL_A'" | run "$A")
tab_b=$(printf 'console.log(await new_tab(%s))' "'$URL_B'" | run "$B")
[ -n "$tab_a" ] && [ "$tab_a" != "$tab_b" ] && echo "PASS two sessions, two tabs ($tab_a / $tab_b)" || { echo "FAIL tabs: '$tab_a' '$tab_b'"; fails=$((fails+1)); }

# B just opened a tab. A's next calls must still hit A's tab, and the other way round.
check "A reads its own page after B opened a tab" "$(echo 'console.log(await js("document.title"))' | run "$A")" "🟢 session-A"
check "B reads its own page" "$(echo 'console.log(await js("document.title"))' | run "$B")" "🟢 session-B"
check "A current_tab is A's tab" "$(echo 'console.log((await current_tab()).targetId)' | run "$A")" "$tab_a"

# A opens a second tab mid-task; B must not move.
tab_a2=$(printf 'console.log(await new_tab(%s))' "'$URL_A#2'" | run "$A")
check "B still on its tab after A's second new_tab" "$(echo 'console.log((await current_tab()).targetId)' | run "$B")" "$tab_b"
check "B click lands on B's page" "$(echo 'await js("document.body.onclick=()=>document.body.dataset.hit=document.title"); await js("document.body.click()"); console.log(await js("document.body.dataset.hit"))' | run "$B")" "🟢 session-B"
shot_b=$(echo 'const p = await screenshot("/tmp/live2539-b.png"); console.log(await js("document.title"))' | run "$B")
check "B screenshot taken on B's page" "$shot_b" "🟢 session-B"

# Agent tabs stay in the background.
check "A's tab is hidden (not in front)" "$(echo 'console.log(await js("document.visibilityState"))' | run "$A")" "hidden"
check "B's tab is hidden (not in front)" "$(echo 'console.log(await js("document.visibilityState"))' | run "$B")" "hidden"
front_after=$(printf '%s' "$FRONT_JS" | run "$A-probe")
check "Alex's front tab unchanged" "$front_after" "$front_before"

# Memory Saver (#2539): an agent tab left idle in the background must still answer. IDLE_WAIT=360 for a real check.
if [ "${IDLE_WAIT:-0}" -gt 0 ]; then
  sleep "$IDLE_WAIT"
  check "B answers after ${IDLE_WAIT}s idle in the background" "$(echo 'console.log(await js("document.title"))' | timeout 60 env -u CLAUDE_CODE_SESSION_ID JFDI_SLOT="$B" "$W")" "🟢 session-B"
fi

# #2540: B's daemon restarts (idle exit, crash, wrapper restart): B's next call is back on B's tab.
(cd /home/alexhillman/andy/system/repos/browser-harness && BU_NAME="${BU_PROFILE:-default}-$B" bun -e 'await (await import("./admin.ts")).restart_daemon()') >/dev/null 2>&1
check "B daemon restarted: back on B's tab" "$(echo 'console.log((await current_tab()).targetId + " " + await js("document.title"))' | run "$B")" "$tab_b 🟢 session-B"

# #2540: A's tab closed underneath it -> TabLost, never another tab.
port=$([ "${BU_PROFILE:-default}" = jobs ] && echo 9333 || echo 9222)
curl -s "http://127.0.0.1:$port/json/close/$tab_a2" >/dev/null; sleep 1
lost=$(echo 'console.log(await js("document.title"))' | run "$A" 2>&1 | grep -o "TabLost: $tab_a2" | head -1)
check "A's tab closed underneath it: TabLost" "$lost" "TabLost: $tab_a2"
check "B unaffected by A's lost tab" "$(echo 'console.log(await js("document.title"))' | run "$B")" "🟢 session-B"

# Clean up: test tabs, then the test daemons (each by its own socket, never by process pattern).
for t in $tab_a $tab_a2 $tab_b; do echo "await close_tab('$t')" | run "$A" >/dev/null; done
for n in "$A" "$B" "$A-probe"; do
  (cd /home/alexhillman/andy/system/repos/browser-harness && BU_NAME="${BU_PROFILE:-default}-$n" bun -e 'await (await import("./admin.ts")).restart_daemon()') >/dev/null 2>&1
done
rm -f /tmp/bu-*-test2539[ab]-$$*.log "${BU_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/browser-harness}"/*-test2539[ab]-$$*.json; ls /tmp/bu-*test2539*.sock /tmp/bu-*test2539*.pid 2>/dev/null | grep -q . && { echo "FAIL leftover test sockets"; fails=$((fails+1)); } || echo "PASS test daemons stopped"
echo "$([ $fails = 0 ] && echo PASS || echo FAIL) live sessions: $fails failures"
exit $fails
