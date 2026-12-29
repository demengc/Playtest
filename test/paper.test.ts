import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { boot, level, metadata, overworld, triggerTimeout, withTimeoutMarker } from './paper-fixture.ts'
import { digest, remaining, type Machine, type Session } from '../src/core.ts'
import { provision } from '../src/paper.ts'
import { settings } from '../src/paper-settings.ts'
import { download } from '../src/download.ts'

const paper = { version: '26.4.1', build: 94, sha256: digest('paper') }

test('download errors never include secrets from the URL or transport', async t => {
  const { m, fetch, deadline } = await fixture(t)
  const secret = 'https://example.org/PRIVATE?access_token=PRIVATE#PRIVATE'
  for (const fail of [
    () => new Response(null, { status: 403 }),
    () => new Response('wrong hash'),
    () => { throw new Error(secret) },
  ]) {
    fetch.mock.mockImplementation(fail)
    await assert.rejects(download(m, secret, paper.sha256, deadline), (error: Error) => {
      assert.match(error.message, /example.org/)
      assert.doesNotMatch(error.message, /PRIVATE/)
      return true
    })
  }
  await assert.rejects(download(m, 'https://user:PRIVATE@example.org', paper.sha256, deadline), { code: 2 })
})

function java(init = boot) {
  return `#!/bin/sh
set -eu
if [ "$1" != "-Dpaperclip.patchonly=true" ]; then
${init}
exit 0
fi
test "$1" = "-Dpaperclip.patchonly=true"
test "$2" = "-jar"
test "$(cat "$3")" = paper
echo patched >> "$0.calls"
mkdir -p cache versions libraries/nested plugins world
echo patched > versions/server.jar
echo library > libraries/nested/library.jar
echo mojang > cache/mojang.jar
`
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'playtest-paper-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const m: Machine = { home, cache: join(home, 'cache'), java: join(home, 'java'), eula: true }
  await writeFile(m.java, java(), { mode: 0o700 })
  const fetch = t.mock.method(globalThis, 'fetch', () => new Response('paper'))
  async function session(name: string, port: number, offline = false): Promise<Session> {
    const dir = join(home, name)
    const server = join(dir, 'server')
    await mkdir(server, { recursive: true })
    return { id: name, name, dir, root: home, server, port, offline }
  }
  return { m, fetch, session, deadline: Date.now() + 10000 }
}

test('concurrent sessions share one preparation and have private runtime files and settings', async t => {
  const { m, fetch, session, deadline } = await fixture(t)
  const a = await session('online', 30001)
  const b = await session('offline', 30002, true)
  await Promise.all([
    provision(m, a, paper, deadline),
    provision({ ...m, home: b.dir }, b, paper, deadline),
  ])
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(fetch.mock.calls[0].arguments[0], `https://fill-data.papermc.io/v1/objects/${paper.sha256}/paper-26.4.1-94.jar`)
  for (const s of [a, b]) {
    for (const [name, text] of Object.entries(await settings(s.port, s.offline))) {
      assert.equal(await readFile(join(s.server, name), 'utf8'), text)
    }
    assert.deepEqual((await readdir(join(s.server, 'world'))).sort(), ['dimensions', 'level.dat'])
    assert.deepEqual((await readdir(join(s.server, overworld))).sort(), ['data', 'region'])
    for (const name of ['logs', 'plugins']) await assert.rejects(readdir(join(s.server, name)), { code: 'ENOENT' })
    assert.equal(await readFile(join(s.server, 'eula.txt'), 'utf8'), 'eula=true\n')
  }
  const readMetadata = async (s: Session) => gunzipSync(await readFile(join(s.server, overworld, 'data/paper/metadata.dat')))
  const saved = await readMetadata(a)
  assert.deepEqual(saved.subarray(0, 39), metadata.subarray(0, 39))
  assert.notDeepEqual(saved, metadata)
  assert.notDeepEqual(saved, await readMetadata(b))
  await provision(m, a, paper, deadline)
  assert.deepEqual(saved, await readMetadata(a))
  const files = [
    'world/level.dat', overworld + '/region/r.0.0.mca',
    'paper.jar', 'cache/mojang.jar', 'versions/server.jar', 'libraries/nested/library.jar',
  ]
  for (const file of files) await writeFile(join(a.server, file), 'changed')
  const c = await session('fresh', 30003)
  await provision(m, c, paper, deadline)
  for (const file of files) {
    const original = await readFile(join(b.server, file))
    assert.notDeepEqual(original, Buffer.from('changed'))
    assert.deepEqual(await readFile(join(c.server, file)), original)
  }
  assert.equal(await readFile(m.java + '.calls', 'utf8'), 'patched\ninitialized\n')
  assert.equal(fetch.mock.callCount(), 1)
})

test('provision repairs managed files on restart and leaves world data and link targets alone', async t => {
  const { m, session, fetch, deadline } = await fixture(t)
  const s = await session('restart', 30001)
  await provision(m, s, paper, deadline)
  const world = join(s.server, 'world')
  const data = join(world, 'level.dat')
  await writeFile(data, 'keep me')
  const properties = join(s.server, 'server.properties')
  await rm(properties)
  await symlink(data, properties)
  await writeFile(join(s.server, 'paper.jar'), 'replaced')
  const cached = join(m.cache, 'downloads', paper.sha256 + '.jar')
  await writeFile(cached, 'corrupt')
  const global = join(s.server, 'config/paper-global.yml')
  await provision(m, s, paper, deadline, {
    async beforeInstall() {
      await writeFile(global, 'misc:\n  enable-nether: true\n  shutdown-edit: keep\n')
    },
  })
  const config = await readFile(global, 'utf8')
  assert.match(config, /shutdown-edit: keep/)
  assert.match(config, /enable-nether: false/)
  assert.equal(await readFile(data, 'utf8'), 'keep me')
  assert.match(await readFile(properties, 'utf8'), /^server-ip=127\.0\.0\.1$/m)
  assert.equal(await readFile(join(s.server, 'paper.jar'), 'utf8'), 'paper')
  assert.equal(await readFile(cached, 'utf8'), 'paper')
  assert.equal(fetch.mock.callCount(), 2)
  await rm(join(s.server, 'libraries'), { recursive: true })
  await symlink(world, join(s.server, 'libraries'))
  await assert.rejects(provision(m, s, paper, deadline), { code: 3 })
  assert.equal(await readFile(data, 'utf8'), 'keep me')
})

test('reset prepares Paper before stopping or discarding the old world', async t => {
  const { m, session, deadline } = await fixture(t)
  const s = await session('reset', 30001)
  await writeFile(join(s.server, 'old'), 'world')
  const global = join(s.server, 'config/paper-global.yml')
  await mkdir(join(s.server, 'config'))
  await writeFile(global, '_version: 31')
  let stopped = false
  const options = {
    fresh: true,
    async beforeInstall() {
      assert.equal(await readFile(join(s.server, 'old'), 'utf8'), 'world')
      assert.equal(await readFile(global, 'utf8'), '_version: 31')
      stopped = true
    },
  }
  await assert.rejects(provision(m, s, { ...paper, sha256: digest('incorrect') }, deadline, options), { code: 1 })
  assert.equal(stopped, false)
  await provision(m, s, paper, deadline, options)
  assert(stopped)
  await assert.rejects(readFile(join(s.server, 'old')), { code: 'ENOENT' })
  assert.equal(await readFile(global, 'utf8'), (await settings(s.port, s.offline))['config/paper-global.yml'])
  assert.deepEqual(gunzipSync(await readFile(join(s.server, 'world/level.dat'))), level)
})

test('a mismatched Paper download never reaches Java or the session', async t => {
  const { m, session, deadline } = await fixture(t)
  const s = await session('mismatch', 30001)
  const incorrect = { ...paper, sha256: digest('different') }
  await assert.rejects(provision(m, s, incorrect, deadline), { code: 1, message: /SHA-256 mismatch/ })
  await assert.rejects(readFile(m.java + '.calls'), { code: 'ENOENT' })
  assert.deepEqual(await readdir(s.server), [])
})

test('a failed or timed out patch publishes nothing and can be retried', async t => {
  const { m, session, deadline } = await fixture(t)
  const s = await session('retry', 30001)
  await writeFile(m.java, java() + 'echo "bad patch" >&2\nexit 1\n')
  await assert.rejects(provision(m, s, paper, deadline), { code: 1, details: { output: 'bad patch' } })
  assert.deepEqual(await readdir(join(m.cache, 'paper')), [])
  await writeFile(m.java, java() + 'exec sleep 5\n')
  await assert.rejects(provision(m, s, paper, Date.now() + 1000), { code: 4, message: /Paperclip preparation timed out/ })
  assert.deepEqual(await readdir(join(m.cache, 'paper')), [])
  assert.deepEqual(await readdir(s.server), [])
  await writeFile(m.java, java())
  await provision(m, s, paper, deadline)
  assert.equal(await readFile(join(s.server, 'versions/server.jar'), 'utf8'), 'patched\n')
})

test('only a completed save after Paper readiness publishes a world, even with a warm runtime', async t => {
  const { m, session } = await fixture(t)
  const s = await session('retry', 30001)
  const cache = join(m.cache, 'paper', paper.sha256)
  for (const name of ['versions', 'cache', 'libraries']) await mkdir(join(cache, name), { recursive: true })
  await writeFile(join(s.server, 'old'), 'keep')
  const options = { fresh: true, beforeInstall: async () => assert.fail('stopped early') }
  async function rejects(init: string, message: RegExp, timeout = false) {
    await writeFile(m.java, java(init))
    const run = (deadline = Date.now() + 10000) => provision(m, s, paper, deadline, options)
    await assert.rejects(timeout ? withTimeoutMarker(m.java, run) : run(), { code: timeout ? 4 : 1, message })
    assert.deepEqual((await readdir(cache)).sort(), ['cache', 'libraries', 'versions'])
    assert.deepEqual(await readdir(s.dir), ['server'])
    assert.equal(await readFile(join(s.server, 'old'), 'utf8'), 'keep')
  }
  await rejects('echo "FAILED TO BIND TO PORT"; exec sleep 5', /FAILED TO BIND TO PORT/)
  await rejects(boot.replace('12:34:56 INFO', 'Worker/INFO').replace('read -r command', 'command=stop'), /shut down cleanly \(0\)/)
  await rejects(boot + 'echo "Could not save data to level_overrides.dat" >&2', /Could not save data/)
  await rejects(boot.replace('Saving worlds', 'Failed to save worlds'), /Failed to save worlds/)
  await rejects(boot + 'echo broken > world/level.dat', /invalid Paper world file: level.dat/)
  await rejects(boot + 'rm -r ' + overworld + '/region', /Missing Paper spawn terrain/)
  await rejects(boot + 'exit 1', /shut down cleanly \(1\)/)
  await rejects(boot + triggerTimeout, /Paper initialization timed out/, true)
  assert.equal(await readFile(m.java + '.timeout', 'utf8'), 'running\n')
  await writeFile(m.java, java())
  await provision(m, s, paper, Date.now() + 10000, { fresh: true })
  assert.deepEqual(gunzipSync(await readFile(join(s.server, 'world/level.dat'))), level)
  assert.doesNotMatch(await readFile(m.java + '.calls', 'utf8'), /patched/)
})

test('killing the CLI during initialization reaps Java and discards its private world', async t => {
  const { m, session, deadline } = await fixture(t)
  const s = await session('interrupted', 30001)
  await writeFile(m.java, java('echo $$ > "$0.pid"; exec sleep 30'))
  await mkdir(join(m.cache, 'downloads'), { recursive: true })
  await writeFile(join(m.cache, 'downloads', paper.sha256 + '.jar'), 'paper')
  const url = new URL('../src/paper.ts', import.meta.url).href
  const args = [m, s, paper, Date.now() + 30000]
  const script = `import { provision } from '${url}'; await provision(...${JSON.stringify(args)})`
  const cli = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' })
  const exit = once(cli, 'exit')
  let pid = 0
  try {
    while (!pid) {
      await sleep(Math.min(50, remaining(deadline)))
      pid = Number(await readFile(m.java + '.pid', 'utf8').catch(() => 0))
    }
  } finally {
    cli.kill('SIGKILL')
    await exit
  }
  const cache = join(m.cache, 'paper', paper.sha256)
  while ((await readdir(cache)).some(name => name.startsWith('.init-'))) await sleep(Math.min(50, remaining(deadline)))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.deepEqual((await readdir(cache)).sort(), ['cache', 'libraries', 'versions'])
  assert.deepEqual(await readdir(s.server), [])
})

test('reset rejects damaged template files before stopping an existing server', async t => {
  const { m, session, deadline } = await fixture(t)
  const s = await session('existing', 30001)
  await provision(m, s, paper, deadline)
  await writeFile(join(s.server, 'world/level.dat'), 'keep')
  const cache = join(m.cache, 'paper', paper.sha256)
  const template = (await readdir(cache)).find(name => name.startsWith('world-v'))!
  const data = join(cache, template, 'dimensions/minecraft/overworld/data')
  const options = { fresh: true, beforeInstall: async () => assert.fail('stopped early') }
  for (const file of [join(cache, template, 'level.dat'), join(data, 'minecraft/world_gen_settings.dat')]) {
    const original = await readFile(file)
    await writeFile(file, original.subarray(0, -1))
    await assert.rejects(provision(m, s, paper, deadline, options), { code: 1, message: /invalid Paper world file/ })
    await writeFile(file, original)
  }
  const malformed = Buffer.from(metadata)
  malformed[31] = 0
  await writeFile(join(data, 'paper/metadata.dat'), gzipSync(malformed))
  await assert.rejects(provision(m, s, paper, deadline, options), { code: 1, message: /UUID format/ })
  await rm(join(data, 'minecraft/world_gen_settings.dat'))
  await assert.rejects(provision(m, s, paper, deadline, options), { code: 1, message: /world_gen_settings/ })
  await symlink(join(s.server, 'world/level.dat'), join(data, 'minecraft/world_gen_settings.dat'))
  await assert.rejects(provision(m, s, paper, deadline, options), { code: 3 })
  assert.equal(await readFile(join(s.server, 'world/level.dat'), 'utf8'), 'keep')
})

test('unsupported Paper pins fail before download or reset', async t => {
  const { m, session, deadline, fetch } = await fixture(t)
  const s = await session('other', 30001)
  const options = { fresh: true, beforeInstall: async () => assert.fail('stopped early') }
  for (const pin of [{ ...paper, version: '26.3' }, { ...paper, build: 93 }, { ...paper, build: 95 }]) {
    await assert.rejects(provision(m, s, pin, deadline, options), { code: 2, message: /26\.4\.1 build 94/ })
  }
  assert.equal(fetch.mock.callCount(), 0)
})
