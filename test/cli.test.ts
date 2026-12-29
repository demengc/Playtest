import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { strToU8, zipSync } from 'fflate'
import { boot, level, overworld } from './paper-fixture.ts'
import { digest, locked, writeJson } from '../src/core.ts'
import { select, sessionKey, sessions } from '../src/sessions.ts'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const deadline = () => Date.now() + 10000

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'playtest-cli-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'project')
  await mkdir(root)
  function run(code: number, ...args: string[]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, '--json', ...args], {
      cwd: home, encoding: 'utf8',
      env: { PATH: process.env.PATH, PLAYTEST_HOME: home, NODE_COMPILE_CACHE: join(home, 'compile-cache') },
    })
    assert.equal(status, code, stdout + stderr)
    const result = JSON.parse(stdout)
    assert.equal(result.ok, code === 0)
    if (code) assert.equal(result.code, code)
    return result
  }
  return { home, root, run }
}

test('concurrent allocations separate names and worktrees, and IDs survive worktree removal', async t => {
  const { home, root, run } = await fixture(t)
  const [a, b, c] = await Promise.all([
    select(home, root, 'default', deadline(), { offline: false }),
    select(home, root, 'gui', deadline(), { offline: true }),
    select(home, home, 'default', deadline(), { offline: false }),
  ])
  assert.equal(new Set([a.port, b.port, c.port]).size, 3)
  assert.deepEqual(new Set((await sessions(home)).map(s => s.id)), new Set([a.id, b.id, c.id]))
  await assert.rejects(select(home, root, 'gui', deadline(), { offline: false }), { code: 3 })
  await rename(root, root + '-moved')
  assert.equal(run(0, 'status', '--id', a.id).state, 'stopped')
  run(2, 'destroy', '--id', a.id, '--project', home)
  run(2, 'destroy', '--id', '../project')
  run(0, 'stop', '--id', a.id)
  assert.equal(run(0, 'destroy', '--id', a.id).destroyed, a.id)
  assert.deepEqual(new Set((await sessions(home)).map(s => s.id)), new Set([b.id, c.id]))
})

test('pruning is opt-in and refuses missing ownership, incomplete runtime metadata and symlinks', async t => {
  const { home, root, run } = await fixture(t)
  const safe = await select(home, root, 'safe', deadline(), { offline: false })
  const unknown = await select(home, root, 'missing', deadline(), { offline: false })
  await rm(join(unknown.dir, 'runtime.json'))
  const id = sessionKey(root, 'link')
  await writeFile(join(root, 'keep'), 'personal files')
  await symlink(root, join(home, 'sessions', id))
  const prune = ['prune', '--older-than', '0']
  assert.deepEqual(run(0, ...prune).candidates, [safe.id])
  assert.deepEqual(run(0, ...prune, '--apply').removed, [safe.id])
  assert.match(run(3, 'destroy', '--id', id).error, /Cannot verify Playtest ownership/)
  run(3, 'destroy', '--id', unknown.id)
  assert.equal(await readFile(join(root, 'keep'), 'utf8'), 'personal files')
  assert.equal(run(0, 'status', '--id', unknown.id).state, 'unknown')
})

test('lock contention reports no dispatch and the fixture prevents concurrent deletion', async t => {
  const { home, root, run } = await fixture(t)
  const s = await select(home, root, 'default', deadline(), { offline: false })
  const key = sessionKey(root, s.name)
  await locked(home, key, deadline(), async () => {
    const result = run(4, 'console', 'test', '--timeout', '1', '--project', root)
    assert.equal(result.dispatched, false)
  })
  await locked(home, 'fixture:' + key, deadline(), async () => {
    run(3, 'destroy', '--id', s.id)
  })
  const marker = join(s.dir, 'fixture.json')
  await writeJson(marker, { owner: 1 })
  assert.equal(run(0, 'status', '--id', s.id).state, 'stopped')
  assert.match(run(3, 'destroy', '--id', s.id).error, /shutdown unconfirmed/)
  const damaged = await select(home, root, 'damaged', deadline(), { offline: false })
  await writeJson(join(damaged.dir, 'release.json'), {})
  const clean = await select(home, root, 'clean', deadline(), { offline: false })
  const preview = run(0, 'prune', '--older-than', '0')
  assert.deepEqual(preview.candidates, [clean.id])
  const applied = run(3, 'prune', '--older-than', '0', '--apply')
  assert.deepEqual(new Set(applied.blocked), new Set(preview.blocked))
  assert.deepEqual(applied.removed, [clean.id])
  assert.match(applied.blocked.find((entry: { id: string }) => entry.id === s.id).reason, /shutdown unconfirmed/)
  assert.match(applied.blocked.find((entry: { id: string }) => entry.id === damaged.id).reason, /interrupted deployment/)
  assert.deepEqual(new Set((await sessions(home)).map(entry => entry.id)), new Set([s.id, damaged.id]))
  await rm(marker)
  run(0, 'destroy', '--id', s.id)
})

test('a stale ID cannot select or delete a replacement, even at the same path', async t => {
  const { home, root, run } = await fixture(t)
  const a = await select(home, root, 'default', deadline(), { offline: false })
  await rename(root, root + '-original')
  await mkdir(root)
  assert.match(run(3, 'status', '--project', root).error, /original checkout/)
  assert.match(run(3, 'console', 'list', '--id', a.id).error, /original checkout/)
  run(0, 'destroy', '--id', a.id)
  const b = await select(home, root, 'default', deadline(), { offline: false })
  assert.notEqual(a.id, b.id)
  await writeFile(join(b.dir, 'keep'), 'replacement')
  run(3, 'destroy', '--id', a.id)
  run(3, 'console', 'list', '--id', a.id)
  assert.equal(await readFile(join(b.dir, 'keep'), 'utf8'), 'replacement')
  assert.equal(run(0, 'status', '--project', root).id, b.id)
})

test('a damaged release is isolated in list and blocks writes over an unversioned world', async t => {
  const { home, root, run } = await fixture(t)
  await writeJson(join(home, 'config.json'), { eula: true })
  const a = await select(home, root, 'default', deadline(), { offline: false })
  const b = await select(home, root, 'other', deadline(), { offline: false })
  await mkdir(a.server)
  await writeFile(join(a.server, 'world'), 'original')
  assert.match(run(3, 'deploy', '--id', a.id).error, /Missing deployment record/)
  for (const record of [{}, { resetting: true }]) {
    await writeJson(join(a.dir, 'release.json'), record)
    const entries = run(0, 'list').sessions
    assert.equal(entries.find((s: {id: string}) => s.id === a.id).state, 'unknown')
    assert.equal(entries.find((s: {id: string}) => s.id === b.id).state, 'stopped')
    assert.match(run(3, 'deploy', '--id', a.id).error, /interrupted deployment/)
  }
  assert.equal(await readFile(join(a.server, 'world'), 'utf8'), 'original')
})

test('unsupported Paper pins block launches but allow session inspection and cleanup', async t => {
  const { home, root, run } = await fixture(t)
  await writeJson(join(home, 'config.json'), { eula: true })
  const paper = { version: '26.4.1', build: 93, sha256: digest('old-paper') }
  const plugin = { name: 'Demo', build: ['unused'], artifact: 'demo.jar' }
  const manifest = join(root, 'playtest.json')
  await writeJson(manifest, { paper, plugin })
  const unsupported = /Unsupported Paper 26\.4\.1 build 93.*26\.4\.1 build 94.*playtest\.json/
  assert.match(run(2, 'start', '--project', root).error, unsupported)
  assert.deepEqual(await sessions(home), [])

  const s = await select(home, root, 'default', deadline(), { offline: false })
  const target = ['--id', s.id]
  await mkdir(join(s.server, 'plugins'), { recursive: true })
  await writeFile(join(s.server, 'plugins/Demo.jar'), 'demo')
  await writeJson(join(s.dir, 'release.json'), {
    paper, plugins: [{ name: 'Demo', version: '1', sha256: digest('demo') }], ready: [],
  })
  assert.match(run(2, 'reset', ...target).error, unsupported)
  await writeJson(manifest, { paper: { ...paper, build: 94, sha256: digest('new-paper') }, plugin })
  assert.match(run(2, 'start', '--project', root).error, unsupported)
  assert.match(run(2, 'restart', ...target).error, unsupported)
  assert.match(run(2, 'deploy', ...target).error, unsupported)
  assert.deepEqual(run(0, 'status', ...target).paper, paper)
  assert.equal(run(0, 'stop', ...target).state, 'stopped')
  assert.equal(run(0, 'destroy', ...target).destroyed, s.id)
})

test('CLI claims one session, waits for plugins, preserves data on deploy and recovers with reset', async t => {
  const { home, root, run } = await fixture(t)
  const java = join(home, 'fake-java')
  await writeFile(java, `#!/bin/sh
if [ "$1" = "-Dpaperclip.patchonly=true" ]; then mkdir cache versions libraries; exit; fi
info() { echo "[12:34:56 INFO]: $1"; }
if [ ! -f plugins/Demo.jar ]; then
  set -eu
${boot}
  exit
fi
if [ -f replacement ]; then mv replacement plugins/Demo.jar; fi
info "[Demo] Enabling Demo v$(cat "$0.version")"
info 'Done (0.42s)! For help, type "help"'
info 'Demo storage available'
while read -r line; do
  case "$line" in
    plugins) info 'ℹ Server Plugins (1):'; info 'Bukkit Plugins:'; info ' - Demo';;
    stop) exit 0;;
    ping) info pong;;
  esac
done
`, { mode: 0o700 })
  await writeJson(join(home, 'config.json'), { eula: true, java })
  const sha256 = digest('fake-paper')
  const downloads = join(home, 'cache', 'downloads')
  await mkdir(downloads, { recursive: true })
  await writeFile(join(downloads, sha256 + '.jar'), 'fake-paper')
  await writeJson(join(root, 'playtest.json'), {
    paper: { version: '26.4.1', build: 94, sha256 },
    plugin: { name: 'Demo', build: ['/usr/bin/true'], artifact: 'demo.jar' },
    ready: ['Demo storage available'],
  })
  const build = (v: string) => writeFile(join(root, 'demo.jar'),
    zipSync({ 'plugin.yml': strToU8('name: Demo\nversion: ' + v) }))
  await build('1')
  const version = java + '.version'
  await writeFile(version, '1')
  const start = ['start', '--new', '--offline', '--project', root, '--timeout', '12']
  const s = run(0, ...start)
  const target = ['--id', s.id]
  try {
    assert.equal(s.state, 'running')
    assert.match(run(3, ...start).error, /already exists/)
    assert.equal(run(0, 'console', 'ping', '--expect', 'pong', ...target).dispatched, true)
    const world = join(s.server, 'world/level.dat')
    const data = join(s.server, 'plugins/Demo/data')
    const metadata = join(s.server, overworld, 'data/paper/metadata.dat')
    const identity = await readFile(metadata)
    assert.deepEqual(gunzipSync(await readFile(world)), level)
    await mkdir(join(s.server, 'plugins/Demo'))
    await writeFile(data, 'plugin data')
    await writeFile(world, 'keep')
    await build('2')
    assert.equal(run(0, 'restart', ...target).plugins[0].version, '1')
    await writeFile(join(s.server, 'replacement'), 'different JAR claiming version 1')
    assert.match(run(3, 'restart', ...target).error, /JARs differ/)
    assert.match(run(3, 'status', ...target).error, /JARs differ/)
    assert.match(run(3, 'test', 'demo.mctest.js', ...target).error, /JARs differ/)
    assert.equal(run(3, 'console', 'ping', ...target).dispatched, false)
    await writeFile(version, '2')
    assert.equal(run(0, 'deploy', ...target).plugins[0].version, '2')
    assert.equal(await readFile(data, 'utf8'), 'plugin data')
    assert.deepEqual(await readFile(metadata), identity)
    await rm(join(s.dir, 'release.json'))
    run(3, 'deploy', ...target)
    assert.equal(await readFile(world, 'utf8'), 'keep')
    assert.equal(run(0, 'reset', ...target).state, 'running')
    assert.deepEqual(gunzipSync(await readFile(world)), level)
    assert.notDeepEqual(await readFile(metadata), identity)
    await assert.rejects(readFile(data), { code: 'ENOENT' })
    assert.equal(await readFile(java + '.calls', 'utf8'), 'initialized\n')
    run(0, 'stop', ...target)
    assert.equal(run(0, 'status', ...target).state, 'stopped')
  } finally {
    run(0, 'destroy', ...target)
  }
  assert.deepEqual(await sessions(home), [])
})
