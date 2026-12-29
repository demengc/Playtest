import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { remaining, writeJson, type Machine, type Session } from '../src/core.ts'
import { initializeRuntime, consoleCommand, launch, logs, status, stop } from '../src/runtime.ts'
import { logPath, socketPath } from '../src/supervisor.ts'

const fake = String.raw`#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
const mode = readFileSync('mode', 'utf8')
if (process.argv.slice(2).join(' ') !== '-Xms512M -Xmx2G -jar paper.jar --nogui --nojline') process.exit(6)
if (mode === 'exit') process.exit(7)
const prefix = mode === 'terminal' ? '[12:34:56 INFO]' : mode === 'file' ? '[12:34:56] [Server thread/INFO]' : '[Server thread/INFO]'
const info = message => console.log(prefix + ': ' + message)
const done = 'Done (1.123s)! For help, type "help"'
const disable = () => info('[Demo] Disabling Demo v1')
const plugins = () => {
  info('ℹ Server Plugins (2):')
  if (mode === 'file') {
    info('Paper Plugins (1):')
    info(' - \x1b[92mDemo\x1b[0m')
    info('Bukkit Plugins (1):')
    info(' - *Lib')
  } else {
    info('Bukkit Plugins:')
    if (mode === 'red') info(' - Demo, \x1b[91mLib\x1b[0m')
    else if (mode === 'wrong-list') info(' - Demo, Lib2')
    else info(' - Demo, Lib')
  }
}
if (mode === 'broken') console.error('Error occurred while enabling MyPlugin')
info('[Demo] Enabling Demo v1')
info(mode === 'wrong-enable' ? '[Lib2] Enabling Lib2 v1' : '[Lib] Enabling Lib v1')
if (mode === 'disabled') disable()
console.error('Plugin [a].* \x1b[32mready\x1b[0m')
if (mode === 'waiting') {
  console.log('[Worker/INFO]: [Task] Done (0.123s)!')
  console.log('[Worker/INFO]: ' + done)
  console.log(done)
  info('[Task] ' + done)
  info('Done (1.123s)!')
  info(done + ' trailing text')
} else info(done)
if (mode === 'silent') plugins()
if (mode !== 'missing') console.log('second signal')
console.log('startup output complete')
for await (const line of createInterface({ input: process.stdin })) {
  console.log('command: ' + line)
  if (line === 'plugins' && mode !== 'silent') {
    if (mode === 'late-disable') disable()
    if (mode === 'late-failure') console.error('Error occurred (in the plugin loader) while enabling Demo v1')
    plugins()
  }
  if (line === 'disable') disable()
  if (line === 'stop') {
    const end = Date.now() + 10000
    while (existsSync('hold-stop') && Date.now() < end) await sleep(20)
    console.error('stopped')
    process.exit(0)
  }
  if (line === 'report') {
    process.stderr.write('✔ Problems: \x1b[')
    await sleep(80)
    console.error('32m0\x1b[0m | Warnings: 0')
  }
}
`

const deadline = () => Date.now() + 5000
const ready = ['Plugin [a].* ready', 'second signal']
const demo = { name: 'Demo', version: '1' }
const lib = { name: 'Lib', version: '1' }

async function fixture(t: TestContext, mode = 'normal') {
  const dir = await mkdtemp(join(tmpdir(), 'playtest-' + 'a'.repeat(110)))
  const s: Session = { id: 'test', root: dir, name: 'one', dir, server: join(dir, 'server'), port: 12345, offline: true }
  const m: Machine = { java: join(dir, 'java.mjs'), cache: dir, home: dir, eula: true }
  t.after(async () => {
    await stop(s, deadline())
    await rm(dir, { recursive: true })
  })
  await initializeRuntime(s.dir)
  await mkdir(s.server)
  await writeFile(m.java, fake, { mode: 0o700 })
  await writeFile(join(s.server, 'mode'), mode)
  return { s, m }
}

test('a status poll accepted before Java spawns observes the launch outcome', async t => {
  const { s, m } = await fixture(t)
  const hook = join(s.dir, 'pause-spawn.mjs')
  // Hold the supervisor at the first runtime rename until it accepts the poll.
  await writeFile(hook, `
    import { subscribe } from 'node:diagnostics_channel'
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    const connected = Promise.withResolvers()
    subscribe('net.server.socket', () => connected.resolve())
    const rename = fs.rename
    fs.rename = async (from, to) => {
      await rename(from, to)
      await connected.promise
    }
    syncBuiltinESMExports()
  `)
  const options = process.env.NODE_OPTIONS
  t.after(() => {
    if (options === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = options
  })
  process.env.NODE_OPTIONS = '--import=' + pathToFileURL(hook)
  await assert.rejects(launch({ ...m, java: join(s.dir, 'missing') }, s, ready, deadline()), {
    code: 1, message: /ENOENT/,
  })
  assert.equal((await launch(m, s, ready, deadline())).state, 'running')
})

test('matches fresh clean output across reads, retaining byte offsets in the raw append log', async t => {
  const { s, m } = await fixture(t)
  const start = await launch(m, s, ready, deadline())
  const result = await consoleCommand(s, 'report', 'Problems: 0', deadline())
  assert.equal(result.dispatched, true)
  assert.equal(result.since, start.cursor)
  assert.equal(result.matched, '✔ Problems: 0 | Warnings: 0')
  const raw = await readFile(logPath(s))
  assert.equal(raw.length, result.cursor)
  assert.deepEqual(await logs(s, 10, result.since), { cursor: raw.length, lines: ['command: report', result.matched] })
  assert.deepEqual((await logs(s, 1)).lines, [result.matched])
  await assert.rejects(consoleCommand(s, 'silent', 'Problems: 0', Date.now() + 250), {
    code: 4, details: { dispatched: true, since: result.cursor },
  })
  assert.equal((await consoleCommand(s, 'say hi', undefined, deadline())).dispatched, true)
  await stop(s, deadline())
  assert.equal((await stop(s, deadline())).state, 'stopped')
  assert.deepEqual((await logs(s, 10, result.cursor)).lines, ['command: silent', 'command: say hi', 'command: stop', 'stopped'])
})

test('rejects multiple lines and expired deadlines before dispatch', async t => {
  const { s, m } = await fixture(t)
  await launch(m, s, ready, deadline())
  for (const invalid of ['say hi\rstop', 'say hi\nstop', '  ', 'hi\0']) {
    await assert.rejects(consoleCommand(s, invalid, undefined, deadline()), { code: 2, details: { dispatched: false } })
  }
  await assert.rejects(consoleCommand(s, 'stop', undefined, Date.now()), { code: 4, details: { dispatched: false } })
  await stop(s, deadline())
  assert.deepEqual((await logs(s, 10)).lines.filter(line => line.startsWith('command:')), ['command: plugins', 'command: stop'])
})

test('requires fresh Paper and every plugin signal on each launch and keeps timed out servers stoppable', async t => {
  const { s, m } = await fixture(t)
  await launch(m, s, ready, deadline())
  await stop(s, deadline())
  async function stopAfterStartup(since: number) {
    const end = deadline()
    while (!(await logs(s, 20, since)).lines.includes('startup output complete')) {
      await sleep(Math.min(20, remaining(end)))
    }
    const info = await status(s)
    assert.equal(info.state, 'starting')
    assert.equal(info.reason, undefined)
    await stop(s, deadline())
  }
  for (const mode of ['missing', 'waiting', 'silent']) {
    await writeFile(join(s.server, 'mode'), mode)
    const since = (await status(s)).cursor
    if (mode === 'silent') {
      await assert.rejects(launch(m, s, ready, Date.now() + 2000, [demo]), { code: 4 })
      await stopAfterStartup(since)
    } else {
      await Promise.all([
        assert.rejects(launch(m, s, ready, deadline(), [demo]), { code: 1 }),
        stopAfterStartup(since),
      ])
    }
    const commands = (await logs(s, 20, since)).lines.filter(line => line.startsWith('command:'))
    assert.deepEqual(commands, mode === 'silent' ? ['command: plugins', 'command: stop'] : ['command: stop'])
  }
})

test('requires every configured plugin in both enable logs and a fresh Paper response', async t => {
  const { s, m } = await fixture(t)
  await assert.rejects(launch(m, s, ready, deadline(), [{ ...demo, version: '2' }]), /Expected Demo v2/)
  await stop(s, deadline())
  for (const mode of ['terminal', 'file']) {
    await writeFile(join(s.server, 'mode'), mode)
    assert.equal((await launch(m, s, ready, deadline(), [demo, lib])).state, 'running')
    await stop(s, deadline())
  }
  for (const [mode, error] of [
    ['wrong-enable', /did not enable: Lib/],
    ['wrong-list', /did not list: Lib/],
    ['red', /Disabled plugin/],
    ['disabled', /Disabling Demo/],
    ['late-disable', /Disabling Demo/],
    ['late-failure', /plugin loader/],
  ] as const) {
    await writeFile(join(s.server, 'mode'), mode)
    await assert.rejects(launch(m, s, ready, deadline(), [demo, lib]), error)
    await assert.rejects(consoleCommand(s, 'report', undefined, deadline()), { code: 3, details: { dispatched: false } })
    await stop(s, deadline())
  }
})

test('a configured plugin disabling invalidates readiness even after launch', async t => {
  const { s, m } = await fixture(t)
  await launch(m, s, ready, deadline(), [demo])
  await consoleCommand(s, 'disable', 'Disabling Demo', deadline())
  const result = await status(s)
  assert.equal(result.state, 'starting')
  assert.match(result.reason!, /Disabling Demo/)
})

test('reports launch failures, including plugins failing before Done', async t => {
  const { s, m } = await fixture(t, 'exit')
  await assert.rejects(launch(m, s, ready, deadline()), /code 7/)
  await writeFile(join(s.server, 'mode'), 'broken')
  await assert.rejects(launch(m, s, ready, deadline()), /Error occurred while enabling MyPlugin/)
})

test('a timed out stop can be retried and only succeeds after exit', async t => {
  const { s, m } = await fixture(t)
  await launch(m, s, ready, deadline())
  const hold = join(s.server, 'hold-stop')
  await writeFile(hold, '')
  try {
    await assert.rejects(stop(s, Date.now() + 500), { code: 4 })
    assert.equal((await status(s)).state, 'stopping')
  } finally {
    await rm(hold)
  }
  assert.equal((await stop(s, deadline())).state, 'stopped')
  assert.deepEqual((await logs(s, 2)).lines, ['command: stop', 'stopped'])
})

test('refuses to act on missing, stale or unverifiable ownership', async t => {
  const { s, m } = await fixture(t)
  await launch(m, s, ready, deadline())
  const path = join(s.dir, 'runtime.json')
  const original = JSON.parse(await readFile(path, 'utf8'))
  try {
    await rm(path)
    await assert.rejects(stop(s, deadline()), { code: 3 })
    await writeJson(path, { ...original, pid: process.pid })
    assert.equal((await status(s)).state, 'unknown')
    await assert.rejects(stop(s, deadline()), { code: 3 })
    await assert.rejects(launch(m, s, ready, deadline()), { code: 3 })
    await assert.rejects(consoleCommand(s, 'stop', undefined, deadline()), { code: 3, details: { dispatched: false } })
  } finally {
    await writeJson(path, original)
  }
  assert.equal((await status(s)).state, 'running')
})

test('stale ownership is cleared only when neither process could be running', async t => {
  const { s } = await fixture(t)
  const child = spawn(process.execPath, ['-e', 'process.exit()'])
  await once(child, 'exit')
  const path = join(s.dir, 'runtime.json')
  const record = { dir: s.dir, token: crypto.randomUUID(), supervisor: child.pid }
  try {
    await writeJson(path, { ...record, phase: 'spawning' })
    await assert.rejects(stop(s, deadline()), { code: 3 })
    await writeJson(path, { ...record, phase: 'live', pid: process.pid })
    await assert.rejects(stop(s, deadline()), { code: 3 })
    await writeJson(path, { ...record, phase: 'live', pid: child.pid })
    assert.equal((await stop(s, deadline())).state, 'stopped')
  } finally {
    await initializeRuntime(s.dir)
  }
})

test('lost acknowledgement leaves dispatch uncertain', async t => {
  const { s } = await fixture(t)
  const token = crypto.randomUUID()
  const path = socketPath(token, s.dir, process.pid)
  await mkdir(dirname(path), { mode: 0o700 })
  const server = createServer(socket => {
    socket.write(token + ' ' + process.pid + '\n')
    socket.once('data', () => socket.destroy())
  })
  const file = join(s.dir, 'runtime.json')
  try {
    server.listen(path)
    await once(server, 'listening')
    await writeJson(file, { dir: s.dir, token, phase: 'live', supervisor: process.pid, pid: process.pid })
    await assert.rejects(consoleCommand(s, 'report', undefined, deadline()), {
      code: 3, details: { dispatched: 'unknown' },
    })
  } finally {
    server.close()
    await rm(dirname(path), { recursive: true })
    await initializeRuntime(s.dir)
  }
})

test('another CLI can manage Java after interruption during launch', async t => {
  const { s, m } = await fixture(t)
  const url = new URL('../src/runtime.ts', import.meta.url).href
  const script = `import { launch } from '${url}'; await launch(${JSON.stringify(m)}, ${JSON.stringify(s)}, ['never'], Date.now() + 30000)`
  const cli = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' })
  const exit = once(cli, 'exit')
  const end = deadline()
  try {
    while (!(await status(s)).pid) await sleep(Math.min(50, remaining(end)))
  } finally {
    cli.kill('SIGKILL')
    const [, signal] = await exit
    assert.equal(signal, 'SIGKILL')
  }
  assert.equal((await status(s)).state, 'starting')
  assert.equal((await stop(s, deadline())).state, 'stopped')
})
