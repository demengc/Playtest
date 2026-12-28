# Test with a real client

**Minecraft opens a window and can recenter the pointer.** Use [console checks](../README.md#test-a-plugin) when you need uninterrupted desktop control.

## Run a disposable client on macOS

1. Launch vanilla Minecraft 26.4.1 once to install its libraries and assets. Set `PLAYTEST_MINECRAFT` if they live outside `~/Library/Application Support/minecraft`.
2. From the plugin checkout, claim a new loopback session and verify the player joins.

```sh
playtest start --new --offline --session gui
playtest client TestPlayer --session gui -- playtest player status --json
```

Look for `"inWorld": true` and the server address from `start`. The synthetic player needs no Microsoft login. Account-service errors can appear in `client.log`. Other local users can impersonate offline players, so reserve this mode for disposable data.

Each `client PLAYER -- PROGRAM [ARGS...]` run uses a fresh game directory with Fabric Loader 0.20.1, Fabric API 0.170.1 and MCPFabric 1.2.0. Playtest verifies the player and world, runs the program from the project root, then closes the client and removes its temporary files. The server stays running.

## Test a menu

Save this as `playtest/rewards.mctest.js` in the plugin project. Adapt the command and title to your plugin. Give the test player any required permissions first.

```js
test("Open the rewards menu", async () => {
  await mc.send_chat({ message: "/rewards" })
  await expect.poll(async () => (await mc.container_state()).title).toBe(params.title)
  await mc.container_close()
})
```

```sh
playtest client TestPlayer --session gui -- \
  playtest test playtest/rewards.mctest.js --param title=Rewards --json
```

You can pass multiple files and repeat `--param KEY=VALUE`. Each file must pass at least one test. The CLI reports empty or entirely skipped files in `unexecuted` and verifies the player and world again before returning success. Check the CLI exit code as well as `summary`, `report` and `artifacts`.

For several steps with the same player, run one script after `--`. Nested commands inherit the session ID, project, name and client. Keep the workflow in the foreground. Only its commands can change that session while it runs. Use `restart` to check persistence, then `player join` to reconnect.

On interruption Playtest stops the workflow and client process groups. If shutdown is unconfirmed, changes stay blocked. Inspect `fixture.json` in the session directory locally. It contains process IDs and a private token. Check process ownership and both groups before moving the marker aside. Leave it in place if uncertain.

| Flag position | JSON output |
| --- | --- |
| `client … --json -- PROGRAM` | Client launch and workflow result on stdout. |
| `client … -- playtest test … --json` | Test report paths and summary on stderr, alongside other program output. |

The runner saves a JSON report and, on failure, available screenshots and context under the session’s `artifacts/`. Copy evidence out before running `playtest destroy --session gui`.

## Use an existing test client

1. Start an online session with `playtest start`. Save or join its exact `127.0.0.1:PORT` address in a dedicated MCPFabric client.
2. Merge the following `client` object into [machine settings](../README.md#local-settings-and-development). Use the current `~/.mcpfabric/bridges/<pid>.json` and the matching game config. Update the discovery path when Minecraft restarts.

```json
{
  "client": {
    "player": "TestPlayer",
    "discovery": "/Users/me/.mcpfabric/bridges/12345.json",
    "config": "/Users/me/TestGame/config/mcpfabric.config.json"
  }
}
```

3. Run `playtest player status`. Playtest checks which process owns the authenticated loopback bridge with `lsof`. Once connected, it verifies the player and world ID. On mismatch, check the discovery file, game config and server address.

| Command | Action |
| --- | --- |
| `playtest player join` | Connect to the saved server or rejoin after a restart. |
| `playtest player chat "/rewards"` | Send chat or a slash command. |
| `playtest player menu --json` | Read the title, items, lore and slot numbers. |
| `playtest player click 12` | Click slot 12. You must verify the menu and item first. The CLI checks world and slot bounds only. |
| `playtest player screenshot` | Save an image and print its path. |
| `playtest player close` | Close the open container. |
| `playtest player leave` | Disconnect the verified player with a console kick. |

Before confirming a change, check the menu ID, title, target, item and lore together in the last snapshot. A click is a separate request. Verify the result independently on the server.

Run `playtest test playtest/rewards.mctest.js --param title=Rewards --json` directly while connected. Each player command or test holds an exclusive client lock. Authenticated multiplayer and separate staff and target accounts remain unverified.
