# Playtest

Build a Minecraft plugin, run it on a private Paper server, and test it from the terminal or a coding agent. Each session has its own loopback port, world, plugin data and logs.

## Install

Use **Node.js 24.19+**, **pnpm 12** and **Java 25** on your `PATH`. The CLI requires Bash, Unix sockets and process groups. Client automation also needs `lsof` at `/usr/sbin/lsof` on macOS or `/usr/bin/lsof` on Linux. Automatic Minecraft launch requires macOS.

From the Playtest checkout, install the CLI and add its directory to your shell’s `PATH`.

```sh
bash scripts/install.sh
export PATH="$HOME/.local/bin:$PATH"
playtest help
```

To also install the [`$playtest` skill](skills/playtest/SKILL.md) for Codex and Claude, run `bash scripts/install.sh --skills`. The installer runs `pnpm install --frozen-lockfile` and links back to this checkout. Keep it in place and rerun after updates.

## Accept the EULA

If you accept the [Minecraft EULA](https://aka.ms/MinecraftEULA), save this setting **once** in `~/.local/share/playtest/config.json`. Create the directory if needed and preserve existing settings.

```json
{ "eula": true }
```

## Test a plugin

Run from a plugin checkout with a [`playtest.json`](#configure-a-plugin). These commands use the console without opening Minecraft.

```sh
playtest start --new
playtest console "list" --expect "players online"
playtest logs --lines 5
playtest stop
```

`start` waits for Paper, the expected plugin versions and configured readiness signals, then checks a fresh console response for every configured plugin. Test your feature with a command whose output shows the expected result. After edits, use `playtest deploy`.

Example agent request

> Use `$playtest` to check that rewards survive a restart. Use the console only, report what changed and clean up your session.

For menus, clicks and screenshots, follow [Test with a real client](docs/client.md). Minecraft opens a window and can recenter your pointer.

## Configure a plugin

Commit `playtest.json` at the plugin’s build root. Adapt the name, build command and JAR path to your project.

```json
{
  "paper": {
    "version": "26.4.1",
    "build": 94,
    "sha256": "63ed116cc87ad2741044ee235b12f1bbcceddbf5699dfbfda6b528e2acf64010"
  },
  "plugin": {
    "name": "Rewards",
    "build": ["./gradlew", "build"],
    "artifact": "build/libs/Rewards-1.0.jar"
  }
}
```

| Field | What to supply |
| --- | --- |
| `paper` | Use the exact [Paper 26.4.1 build 94](https://fill.papermc.io/v3/projects/paper/versions/26.4.1/builds/94) pin and SHA-256 above. To upgrade, update the pin and start a new session or run `playtest reset` to discard existing server data. |
| `plugin.name` | Exact name from `plugin.yml` or `paper-plugin.yml`. |
| `plugin.build` | Executable and arguments, without a shell. For Maven use `["./mvnw", "package"]`. |
| `plugin.artifact` | Relative path or glob matching one JAR inside the project, such as `target/Rewards-1.0.jar`. |
| `dependencies` | Optional array of plugin objects with `name`, public HTTPS `url` and lowercase `sha256`. Include required transitive plugins. Keep credentials out of project files. |
| `ready` | Optional array of literal log messages for delayed initialization. Use a distinctive success message like `["[Rewards] Storage initialized successfully"]`. A substring like `ready` also matches `not ready`. |

Playtest checks plugin identities and dependencies, verifies downloads and copies the runtime into each session. Build commands, plugins and tests run with your user permissions. Use trusted code.

Playtest boots Paper once without plugins to cache a flat Overworld. New sessions and `reset` get private copies with the Nether and End disabled. See [Paper settings and plugin limitations](docs/paper.md).

## Manage sessions

Each worktree gets a `default` session. Use `--project DIR` and `--session NAME` or set `PLAYTEST_PROJECT` and `PLAYTEST_SESSION`.

For parallel runs, claim a name with `playtest start --new --session rewards-1 --json`. It fails if taken. Pass the returned `id` as `--id ID` on subsequent commands, including cleanup. The ID expires on destruction, even if someone reuses the name. Set `PLAYTEST_SESSION_ID` to pin commands in a script. Explicit selectors override it.

| Goal | Command | Effect |
| --- | --- | --- |
| Start testing | `playtest start` | Builds and starts an online server. Reuses a running deployment. |
| Test source changes | `playtest deploy` | Builds and validates before stopping. Replaces top-level plugin JARs and preserves data. |
| Test persistence | `playtest restart` | Verifies and restarts the installed JARs without rebuilding. |
| Inspect a session | `playtest status --json` | Shows state, port, paths, versions, hashes and log cursor. |
| Pause testing | `playtest stop` | Waits for Java to exit. Keeps data and logs. |
| Start clean | `playtest reset` | Rebuilds and deletes the world and plugin data. Keeps the port and console history. |
| Remove a session | `playtest destroy` | Stops it and deletes its files, including test artifacts. |
| Find old sessions | `playtest prune --older-than 7` | Previews eligible stopped sessions across projects by directory age. Add `--apply` to delete them. |

Pruning preserves damaged deployments and sessions with unconfirmed client shutdown. Check `blocked` for reasons and `removed` for completed deletions, even if the command fails.

Hashes identify the recorded deployment. Playtest checks the files on disk after launch, on reuse and before console and client checks. A self-updating plugin can change what Java loaded. Disable automatic updates for reproducible tests.

If a checkout moves, gets replaced or predates checkout verification, recover its session with `playtest list`. Only `status`, `logs`, `stop` and `destroy` work by ID without the original checkout. A missing or invalid deployment record blocks reuse of server data. Save anything you need before running `reset`.

## Automate checks and diagnose failures

`--json` writes one object to stdout with `ok` and, on failure, `code` and `error`. Build output goes to stderr.

| Exit | Meaning | Next step |
| --- | --- | --- |
| 0 | Success | If the command changed data, verify the result independently. |
| 1 | Build, launch or assertion failed | Check stderr, `playtest logs` and any test report. |
| 2 | Invalid usage or configuration | Check `playtest help`, the project file and machine settings. |
| 3 | Operation blocked | Check the session and client identity. Leave files and processes alone if ownership is uncertain. |
| 4 | Timeout | Inspect `playtest status` and fresh logs before retrying. A server may still be starting. |

`console` writes one line to Java stdin. `--expect TEXT` waits for fresh output containing that literal text. A `dispatched` value of `false` means no write occurred. For `true` or `"unknown"`, check the outcome before repeating the command.

Use `playtest logs --since BYTE` with the command’s `since` offset or the preceding status `cursor` to exclude older output. Increase `--lines` to read more than the last 80 lines.

`--timeout SEC` includes lock waits. Defaults are 180 seconds for `start`, `deploy`, `restart`, `reset` and `client`, 90 for `test`, 10 for `console` and 30 otherwise.

## Local settings and development

| Setting | Purpose |
| --- | --- |
| `java`, `cache`, [`client`](docs/client.md#use-an-existing-test-client) | Optional keys in the machine’s `config.json` for the Java executable, absolute cache path and dedicated client. |
| `PLAYTEST_HOME` | Relocates settings, sessions and locks. Use the same home for concurrent agents. |
| `PLAYTEST_EULA=true` | Records acceptance for the current environment only. |

From a fresh Playtest checkout, run `pnpm install --frozen-lockfile` or use the [installer](#install). Run `pnpm run check` and `pnpm test`. The suite uses temporary directories, fake Java processes and local mock bridges.

CI checks pull requests and pushes to `main` on Linux with Node.js 24.19.0 and macOS with Node.js 24.x. Both jobs install the CLI and skills in a clean home, run `playtest list --json`, type-check and run the full suite.
