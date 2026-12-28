---
name: playtest
description: Test Minecraft plugins on isolated Paper servers. Use for console checks, rendered menu tests with MCPFabric, and verification of permissions or stored data.
---

# Playtest

## Choose the smallest useful test

Read the project guidance, `playtest.json` and existing scenarios. Define an observable pass condition. Reproduce regressions before editing when feasible.

| Question | Test |
| --- | --- |
| Does the logic work? | Focused project tests. |
| Does the plugin load, respond or persist state? | Paper console and fresh logs. |
| Can a player complete the interaction? | The project’s real-client scenario and a server-side state check. |

## Isolate the run

1. Check the checkout, session environment variables and `playtest list --json`. Prefer a project smoke script that manages its own session. Capture its output. If it cleans up automatically, skip manual cleanup.
2. For manual runs, claim a unique name with `playtest start --new --session NAME --json`. On conflict choose another name.
3. Verify the root, ID, mode, port, hashes and `running` state. Set `PLAYTEST_SESSION_ID` to the returned ID for the rest of the run or pass `--id ID` each time.

Let the CLI check EULA acceptance. Ask only if it reports missing acceptance and the user has not already accepted.

`start` reuses a running deployment. After edits, run `playtest deploy --json` and check the new JAR hash. Use `restart` to test persistence without rebuilding. Recheck readiness and client identity after either operation.

## Verify the effect

Record the initial state and the byte `cursor` from `playtest status --json`. Send one console line at a time. Match specific, fresh output with a deadline.

```sh
playtest console "list" --expect "players online" --timeout 10 --json
```

| `dispatched` | Meaning | Action |
| --- | --- | --- |
| `false` | No write | Fix the cause before retrying. |
| `true` | Written to stdin | Query the affected record or player independently. |
| `"unknown"` or lost reply | Delivery uncertain | Reconcile by ID before any repeat or undo. |

Read `playtest logs --since "$cursor" --lines 200 --json` with the saved cursor or the command’s `since`. A fresh match can come from unrelated activity. For temporary access, compare original membership, active membership, expiry after extension and final membership against the audit history.

## Exercise the GUI only when needed

Warn the user before launching Minecraft. It can take focus and recenter the pointer. If the desktop must stay available, use console checks and report the untested GUI behavior.

- For a synthetic player on macOS, install vanilla 26.4.1 assets and use a disposable `playtest start --offline` session. Run related steps in one `playtest client TestPlayer -- PROGRAM [ARGS...]` invocation. The program’s output goes to stderr.
- For a real account, use online mode and a dedicated MCPFabric profile. Keep credentials and machine settings out of the project.

Run saved scenarios with `playtest test FILE --param KEY=VALUE --json`. For manual checks, verify `player status` against the expected player and world. Stop on mismatch.

Read `player menu` before clicking. Check the title, container ID, target, unique item and lore together in the last snapshot. Click the reported slot and verify the effect. Capture `player screenshot` for visual claims.

## Clean up and report

Restore only access changed by the test. Confirm the original state and copy evidence outside the session.

- After verification, run `playtest destroy --id ID` only on your disposable session. Check the returned ID.
- If the outcome is unclear, run `playtest stop --id ID`. Confirm shutdown and retain the session for inspection.
- If ownership is unclear, leave processes and files untouched.

Report the tested revision, session, expected and observed results, evidence, cleanup and remaining gaps. Redact credentials. Distinguish synthetic runs from authenticated or multi-player tests.
