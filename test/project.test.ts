import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zipSync } from 'fflate'
import { triggerTimeout, withTimeoutMarker } from './paper-fixture.ts'
import { digest, remaining, type Machine, type Session } from '../src/core.ts'
import { install, project, stage, verifyInstalled } from '../src/project.ts'

const paper = { version: '26.4.1', build: 94, sha256: 'a'.repeat(64) }
const plugin = { name: 'Demo', build: ['./gradlew', ':plugin:jar'], artifact: 'target/Demo-*.jar' }
const config = { paper, plugin }

function jar(descriptor: string, entry = 'plugin.yml') {
  return Buffer.from(zipSync({ [entry]: Buffer.from(descriptor) }))
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'playtest-project-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'project')
  const dir = join(home, 'session')
  const m: Machine = { home, cache: join(home, 'cache'), java: 'java', eula: false }
  const s: Session = { root, dir, server: join(dir, 'server'), port: 25565, name: 'test', id: 'test', offline: false }
  await mkdir(dir)
  await mkdir(join(root, 'target'), { recursive: true })
  await writeFile(join(root, 'gradlew'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const file = join(root, 'target', 'Demo-1.jar')
  const plugins = join(s.server, 'plugins')
  const manifest = join(root, 'playtest.json')
  await writeFile(manifest, JSON.stringify(config))
  const run = async (deadline = Date.now() + 5000) => stage(m, s, await project(root), deadline)
  return { m, s, root, file, plugins, manifest, run }
}

test('project defaults optional arrays and rejects invalid recipes and duplicate names', async t => {
  const { root, manifest } = await fixture(t)
  assert.deepEqual(await project(root), { ...config, dependencies: [], ready: [] })
  const dependency = { name: 'Other', url: 'https://example.org/other.jar', sha256: 'b'.repeat(64) }
  for (const invalid of [
    { ...config, extra: true }, { ...config, ready: [''] },
    { ...config, paper: { ...paper, sha256: 'x' } },
    { ...config, plugin: { ...plugin, extra: true } },
    { ...config, plugin: { ...plugin, build: 'mvn package' } },
    { ...config, plugin: { ...plugin, build: [] } },
    { ...config, plugin: { ...plugin, name: '../escape' } },
    { ...config, plugin: { ...plugin, artifact: '../outside.jar' } },
    { ...config, dependencies: [{ ...dependency, name: 'demo' }] },
    { ...config, dependencies: [{ ...dependency, url: 'http://example.org/file.jar' }] },
  ]) {
    await writeFile(manifest, JSON.stringify(invalid))
    await assert.rejects(project(root), { code: 2 })
  }
})

test('build uses the project cwd, passes literal arguments and keeps both output streams off stdout', async t => {
  const { m, s, root, manifest, file } = await fixture(t)
  await writeFile(join(root, 'mvnw'), `#!/usr/bin/env node
if (process.argv[2] !== 'package' || process.argv[3] !== '-Dvalue=$HOME a *') process.exit(1)
console.log('build stdout')
console.error('build stderr')
`, { mode: 0o700 })
  await writeFile(manifest, JSON.stringify({ paper, plugin: { ...plugin, build: ['./mvnw', 'package', '-Dvalue=$HOME a *'] } }))
  await writeFile(file, jar('name: Demo\nversion: 1.10'))
  const module = new URL('../src/project.ts', import.meta.url)
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { project, stage } from '${module.href}'
    const s = ${JSON.stringify(s)}
    console.log(JSON.stringify(await stage(${JSON.stringify(m)}, s, await project(s.root), Date.now() + 5000)))
  `])
  assert.equal(JSON.parse(stdout)[0].version, '1.10')
  assert.match(stderr, /build stdout/)
  assert.match(stderr, /build stderr/)
})

test('failed or timed out builds never deploy an existing artifact', async t => {
  const { root, file, run } = await fixture(t)
  await writeFile(file, jar('name: Demo\nversion: 1'))
  const wrapper = join(root, 'gradlew')
  await writeFile(wrapper, '#!/bin/sh\nexit 17\n')
  await assert.rejects(run(), { code: 1, message: /17/ })
  await writeFile(wrapper, `#!/bin/sh\n${triggerTimeout}\n`)
  await assert.rejects(withTimeoutMarker(wrapper, run), { code: 4, message: /Build timed out/ })
  assert.equal(await readFile(wrapper + '.timeout', 'utf8'), 'running\n')
  await rm(wrapper)
  await assert.rejects(run(), { code: 1, message: /gradlew/ })
})

test('after CLI SIGKILL the next build waits for the orphan to finish writing its JAR', async t => {
  const { m, root, file, run } = await fixture(t)
  const fresh = jar('name: Demo\nversion: 2')
  await writeFile(join(root, 'fresh'), fresh)
  await writeFile(join(root, 'gradlew'), `#!/bin/sh
if [ ! -f started ]; then
  touch started
  while [ ! -f release ] && [ -f started ]; do sleep 0.02; done
  echo stale > target/Demo-1.jar
  exit 1
fi
test "$(cat target/Demo-1.jar)" = stale || exit 2
cp fresh target/Demo-1.jar
`)
  const cli = spawn(process.execPath, [
    fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'start', '--project', root, '--session', 'orphan', '--timeout', '10',
  ], { stdio: 'ignore', env: { PATH: process.env.PATH, PLAYTEST_HOME: m.home, PLAYTEST_EULA: 'true' } })
  const exit = once(cli, 'exit')
  const deadline = Date.now() + 5000
  try {
    while (!(await readdir(root)).includes('started')) {
      assert.equal(cli.exitCode, null, 'CLI exited before the build started')
      remaining(deadline)
      await sleep(20)
    }
    cli.kill('SIGKILL')
    assert.deepEqual(await exit, [null, 'SIGKILL'])
    await assert.rejects(run(Date.now() + 500), { code: 4, message: /waiting for lock/ })
  } finally {
    await writeFile(join(root, 'release'), '')
    if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL')
    await exit
  }
  assert.equal((await run())[0].version, '2')
  assert.deepEqual(await readFile(file), fresh)
})

test('artifact must resolve to one real project JAR', async t => {
  const { s, root, file, run } = await fixture(t)
  await assert.rejects(run(), /No JAR/)
  const extra = join(root, 'target', 'Demo-2.jar')
  await writeFile(file, jar('name: Demo\nversion: 1'))
  await writeFile(extra, jar('name: Demo\nversion: 2'))
  await assert.rejects(run(), /Multiple JARs/)
  await rm(join(root, 'target'), { recursive: true })
  await writeFile(join(s.dir, 'Demo-1.jar'), jar('name: Demo\nversion: 1'))
  await symlink(s.dir, join(root, 'target'))
  await assert.rejects(run(), { code: 3 })
})

test('rejects invalid descriptors and missing Bukkit or Paper dependencies before installation', async t => {
  const { s, file, plugins, run } = await fixture(t)
  await mkdir(plugins, { recursive: true })
  const live = join(plugins, 'Demo.jar')
  await writeFile(live, 'live')
  for (const bytes of [
    Buffer.from('not a zip'), jar('empty', 'other.yml'), jar('name: Wrong\nversion: 1'),
    jar('name: Demo'), jar('name: Demo\nversion: ${version}'), jar('name: Demo\nversion: 1\ndepend: Invalid'),
  ]) {
    await writeFile(file, bytes)
    await assert.rejects(run(), { code: 1, message: /Invalid JAR for Demo/ })
  }
  await writeFile(file, jar('name: Demo\nversion: 1\ndepend: [Required]'))
  await assert.rejects(run(), { code: 2, message: /requires Required/ })
  await writeFile(file, jar('name: Demo\nversion: 1\ndependencies:\n  bootstrap:\n    Loader: {}', 'paper-plugin.yml'))
  await assert.rejects(run(), { code: 2, message: /requires Loader/ })
  await assert.rejects(readdir(join(s.dir, 'staged')), { code: 'ENOENT' })
  assert.equal(await readFile(live, 'utf8'), 'live')
})

test('checks cached dependencies transitively and installs private copies while preserving data', async t => {
  const { s, m, file, manifest, run, plugins } = await fixture(t)
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected dependency download'))
  const main = jar('name: Demo\nversion: 1\ndepend: [Library, Alias]\nsoftdepend: [Absent]')
  await writeFile(file, main)
  await mkdir(join(m.cache, 'downloads'), { recursive: true })
  async function dependency(bytes: Buffer) {
    const sha256 = digest(bytes)
    const cached = join(m.cache, 'downloads', sha256 + '.jar')
    await writeFile(cached, bytes)
    await writeFile(manifest, JSON.stringify({ ...config, dependencies: [{ name: 'Library', sha256, url: 'https://example.org/file.jar' }] }))
    return cached
  }
  await dependency(jar('name: Other\nversion: 1'))
  await assert.rejects(run(), /Invalid JAR for Library/)
  await dependency(jar('name: Library\nversion: 1\nprovides: [Alias]\ndepend: [Missing]'))
  await assert.rejects(run(), /Library requires Missing/)
  const library = jar('name: Library\nversion: 2\nprovides: [Alias]\ndependencies:\n  server:\n    Optional: { required: false }', 'paper-plugin.yml')
  const cached = await dependency(library)
  await mkdir(join(plugins, 'Demo'), { recursive: true })
  await writeFile(join(plugins, 'Demo', 'data.jar'), 'keep')
  await writeFile(join(plugins, 'settings.yml'), 'keep')
  for (const old of ['Demo.jar', 'Demo-old.jar', 'Unused.JAR']) await writeFile(join(plugins, old), 'old')
  const release = await run()
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(release, [
    { name: 'Demo', version: '1', sha256: digest(main) },
    { name: 'Library', version: '2', sha256: digest(library) },
  ])
  assert.equal(await readFile(join(plugins, 'Demo.jar'), 'utf8'), 'old')
  await writeFile(file, 'changed')
  await writeFile(cached, 'changed')
  await install(s)
  assert.deepEqual((await readdir(plugins)).sort(), ['Demo', 'Demo.jar', 'Library.jar', 'settings.yml'])
  assert.deepEqual(await readFile(join(plugins, 'Demo.jar')), main)
  assert.deepEqual(await readFile(join(plugins, 'Library.jar')), library)
  assert.equal(await readFile(join(plugins, 'Demo', 'data.jar'), 'utf8'), 'keep')
  await verifyInstalled(s, release)
  const extra = join(plugins, 'Extra.JAR')
  await writeFile(extra, library)
  await assert.rejects(verifyInstalled(s, release), { code: 3 })
  await rm(extra)
  await writeFile(join(plugins, 'Library.jar'), 'mutated')
  await assert.rejects(verifyInstalled(s, release), { code: 3 })
  await rm(join(plugins, 'Library.jar'))
  await assert.rejects(verifyInstalled(s, release), { code: 3 })
})

test('install refuses a linked plugins directory or JAR without changing the target', async t => {
  const { s, root, file, run, plugins } = await fixture(t)
  const original = jar('name: Demo\nversion: 1')
  await writeFile(file, original)
  await run()
  await mkdir(s.server)
  await symlink(join(root, 'target'), plugins)
  await assert.rejects(install(s), { code: 3 })
  await rm(plugins)
  await mkdir(plugins)
  await symlink(file, join(plugins, 'Demo.jar'))
  await assert.rejects(install(s), { code: 3 })
  assert.deepEqual(await readFile(file), original)
})
