import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { digest, type Machine, type Session } from '../src/core.ts'
import { provision } from '../src/paper.ts'
import { download } from '../src/download.ts'

const paper = { version: '26.4.1', build: 93, sha256: digest('paper') }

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
const patch = `#!/bin/sh
set -eu
test "$1" = "-Dpaperclip.patchonly=true"
test "$2" = "-jar"
test "$(cat "$3")" = paper
echo patched >> "$0.calls"
mkdir -p cache versions libraries/nested plugins world
echo patched > versions/server.jar
echo library > libraries/nested/library.jar
echo mojang > cache/mojang.jar
`

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'playtest-paper-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const m: Machine = { home, cache: join(home, 'cache'), java: join(home, 'java'), eula: true }
  await writeFile(m.java, patch, { mode: 0o700 })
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
  assert.equal(fetch.mock.calls[0].arguments[0], `https://fill-data.papermc.io/v1/objects/${paper.sha256}/paper-26.4.1-93.jar`)
  for (const s of [a, b]) {
    assert.deepEqual((await readdir(s.server)).sort(), ['cache', 'eula.txt', 'libraries', 'paper.jar', 'server.properties', 'versions'])
    assert.equal(await readFile(join(s.server, 'eula.txt'), 'utf8'), 'eula=true\n')
    const lines = (await readFile(join(s.server, 'server.properties'), 'utf8')).trim().split('\n')
    const props = Object.fromEntries(lines.map(line => line.split('=')))
    assert.equal(props['server-ip'], '127.0.0.1')
    assert.equal(props['server-port'], String(s.port))
    assert.equal(props['online-mode'], String(!s.offline))
    assert.equal(props['white-list'], 'false')
    assert.equal(props['enforce-secure-profile'], String(!s.offline))
    assert.equal(props['enable-rcon'], 'false')
    assert.equal(props['level-type'], 'minecraft:flat')
    assert.ok(JSON.parse(props['generator-settings']).layers.length)
  }
  const files = ['paper.jar', 'cache/mojang.jar', 'versions/server.jar', 'libraries/nested/library.jar']
  for (const file of files) await writeFile(join(a.server, file), 'changed')
  const c = await session('fresh', 30003)
  await provision(m, c, paper, deadline)
  for (const file of files) {
    const original = await readFile(join(b.server, file), 'utf8')
    assert.notEqual(original, 'changed')
    assert.equal(await readFile(join(c.server, file), 'utf8'), original)
  }
  assert.equal(await readFile(m.java + '.calls', 'utf8'), 'patched\n')
  assert.equal(fetch.mock.callCount(), 1)
})

test('provision repairs managed files on restart and leaves world data and link targets alone', async t => {
  const { m, session, deadline } = await fixture(t)
  const s = await session('restart', 30001)
  await provision(m, s, paper, deadline)
  const world = join(s.server, 'world')
  await mkdir(world)
  const data = join(world, 'level.dat')
  await writeFile(data, 'keep me')
  const properties = join(s.server, 'server.properties')
  await rm(properties)
  await symlink(data, properties)
  await writeFile(join(s.server, 'paper.jar'), 'replaced')
  await provision(m, s, paper, deadline)
  assert.equal(await readFile(data, 'utf8'), 'keep me')
  assert.match(await readFile(properties, 'utf8'), /^server-ip=127\.0\.0\.1$/m)
  assert.equal(await readFile(join(s.server, 'paper.jar'), 'utf8'), 'paper')
  await rm(join(s.server, 'libraries'), { recursive: true })
  await symlink(world, join(s.server, 'libraries'))
  await assert.rejects(provision(m, s, paper, deadline), { code: 3 })
  assert.deepEqual(await readdir(world), ['level.dat'])
})

test('reset prepares Paper before stopping or discarding the old world', async t => {
  const { m, session, deadline } = await fixture(t)
  const s = await session('reset', 30001)
  await writeFile(join(s.server, 'old'), 'world')
  let stopped = false
  const options = {
    fresh: true,
    async beforeInstall() {
      assert.equal(await readFile(join(s.server, 'old'), 'utf8'), 'world')
      stopped = true
    },
  }
  await assert.rejects(provision(m, s, { ...paper, sha256: digest('incorrect') }, deadline, options), { code: 1 })
  assert.equal(stopped, false)
  await provision(m, s, paper, deadline, options)
  assert(stopped)
  await assert.rejects(readFile(join(s.server, 'old')), { code: 'ENOENT' })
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
  await writeFile(m.java, patch + 'echo "bad patch" >&2\nexit 1\n')
  await assert.rejects(provision(m, s, paper, deadline), { code: 1, details: { output: 'bad patch' } })
  await writeFile(m.java, patch + 'exec sleep 5\n')
  await assert.rejects(provision(m, s, paper, Date.now() + 250), { code: 4 })
  assert.deepEqual(await readdir(s.server), [])
  await writeFile(m.java, patch)
  await provision(m, s, paper, deadline)
  assert.equal(await readFile(join(s.server, 'versions/server.jar'), 'utf8'), 'patched\n')
})
