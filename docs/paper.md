# Paper test servers

Playtest supports only [Paper 26.4.1 build 94](../README.md#configure-a-plugin). **Plugins cannot customize initial spawn generation.** Playtest prepares the flat Overworld (plains, seed `243`, no structures) before loading them.

| Operation | World and plugin data |
| --- | --- |
| New session or `reset` | Private copy of the template, new world UUID, clean plugin data and settings |
| `restart`, `deploy` or starting a stopped session | Existing world, UUID, plugin data and unrelated global settings |

Older sessions still support `list`, `status`, `logs`, `stop` and `destroy`. To test again, update `playtest.json` and use a new session name or reset the old session.

## Settings that affect tests

Each launch rewrites `server.properties` and merges four overrides into `config/paper-global.yml`. Invalid YAML, symlinks or a schema version other than 32 block launch.

| Setting | Effect |
| --- | --- |
| `misc.enable-nether` and `misc.enable-end` set to `false` | Paper skips both dimensions. Existing files stay on disk. |
| `spark.enabled` and `update-checker.enabled` set to `false` | No background profiling or startup update check. |
| `network-compression-threshold=-1` | Disables compression to save CPU at the cost of more loopback traffic. |
| View and simulation distances of 4 chunks | Limit visibility and ticking range. |
| `pause-when-empty-seconds=-1` | Scheduled tasks keep running without players. |

The [optimization guide](https://github.com/YouHaveTrouble/minecraft-optimization) informed the network and distance settings.

<details>
<summary>Check dimensions in a running session</summary>

```sh
playtest console "execute in minecraft:overworld run list" --expect "players online"
playtest console "execute in minecraft:the_nether run list" --expect "Unknown dimension 'minecraft:the_nether'"
playtest console "execute in minecraft:the_end run list" --expect "Unknown dimension 'minecraft:the_end'"
```

</details>

## Rebuild a damaged template

With no commands using the cache, remove the affected `world-v*` directory under `~/.local/share/playtest/cache/paper/<jar-sha256>/` (or your configured cache). The next new session or reset rebuilds it. Changing the JAR, template format or initialization settings selects a new template automatically.
