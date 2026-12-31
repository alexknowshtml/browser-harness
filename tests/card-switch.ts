// Which env turns the live Browser card on (andy#2576). Inside a detached job BU_CARD=0 is ignored, so a helper that
// copies an old run's BU_CARD=0 can't freeze its job card; BU_CARD=private still hides a page everywhere.
import { cardOn } from "../card";

const KEYS = ["DISCORD_THREAD_ID", "BU_CARD", "ANDY_DETACHED_JOB"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let failed = 0;
const cases: Array<[Partial<Record<(typeof KEYS)[number], string>>, boolean, string]> = [
  [{}, false, "no thread: off"],
  [{ DISCORD_THREAD_ID: "1" }, true, "thread session: on"],
  [{ DISCORD_THREAD_ID: "1", BU_CARD: "0" }, false, "thread session, BU_CARD=0: off"],
  [{ DISCORD_THREAD_ID: "1", BU_CARD: "0", ANDY_DETACHED_JOB: "j" }, true, "detached job ignores BU_CARD=0"],
  [{ DISCORD_THREAD_ID: "1", BU_CARD: "private", ANDY_DETACHED_JOB: "j" }, false, "detached job, BU_CARD=private: off"],
  [{ DISCORD_THREAD_ID: "1", BU_CARD: "private" }, false, "thread session, BU_CARD=private: off"],
];
for (const [env, want, label] of cases) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  const ok = cardOn() === want;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} card switch: ${label}`);
}
for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
if (failed) process.exit(1);
