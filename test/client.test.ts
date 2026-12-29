import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createSocket, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { player } from '../src/client.ts'
import { digest, Failure, writeJson, type Detail, type PlayerAction } from '../src/core.ts'
import { select } from '../src/sessions.ts'
import { socketPath } from '../src/supervisor.ts'

const worldId = 'mp:661a487ee1368563'
const name = 'FixturePlayer'
const token = 'synthetic-token'

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'playtest-client-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const s = await select(home, home, 'default', Date.now() + 5000, { offline: true })
  s.port = 25001
  await writeJson(join(s.dir, 'owner.json'), {
    ...JSON.parse(await readFile(join(s.dir, 'owner.json'), 'utf8')), port: s.port,
  })
  const client = { player: name, discovery: join(home, process.pid + '.json'), config: join(home, 'mod.json') }
  const m = { home, client, cache: home, java: 'java', eula: true }
  const calls: { method: string; params: Detail }[] = []
  const info = { kind: 'multiplayer', player: name, worldId }
  const screen = { inWorld: true, screen: 'none', canJoin: false, lastWorldId: 'mp:unrelated' }
  const behavior = { redirect: false, switchAfterChat: false }
  const started = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    assert.equal(req.url, '/rpc')
    let body = ''
    for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    calls.push(rpc)
    if (behavior.redirect && calls.length === 1) return res.writeHead(307, { location: '/rpc' }).end()
    if (rpc.method === 'session.join') Object.assign(screen, { inWorld: true, canJoin: false, screen: 'none' })
    if (rpc.method === 'chat.send' && behavior.switchAfterChat) info.worldId = 'mp:other'
    const results: Detail = {
      'screen.get': screen, 'session.info': info, 'session.join': { joining: worldId },
      'chat.send': { sent: true }, 'container.state': { open: true, size: 9, title: 'Rewards' },
      'container.click': { open: true }, 'vision.screenshot': { base64: 'dGVzdA==', format: 'jpeg' },
      'events.getRecent': { lastId: 1, events: [] },
    }
    res.end(JSON.stringify({ ok: true, result: results[rpc.method] ?? {} }))
    if (rpc.method === 'container.state') started.resolve()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const port = (server.address() as AddressInfo).port
  const config = { token, worldIdKey: 'synthetic-key', host: '127.0.0.1', port, requireAuth: true }
  const target = { pid: process.pid, side: 'client', player: name, token, url: 'http://127.0.0.1:' + port }
  await writeJson(client.discovery, target)
  await writeJson(client.config, config)
  const run = (action: PlayerAction, args: string[] = [], timeout = 5000) =>
    player(m, s, { action, args, params: [] }, Date.now() + timeout)
  return { home, client, s, m, calls, info, screen, behavior, target, config, run, started: started.promise }
}

async function supervisor(t: TestContext, { s, screen }: Awaited<ReturnType<typeof fixture>>) {
  const token = randomUUID()
  const path = socketPath(token, s.dir, process.pid)
  await mkdir(dirname(path), { mode: 0o700 })
  const commands: string[] = []
  const server = createSocket(socket => {
    socket.write(token + ' ' + process.pid + '\n')
    socket.once('data', line => {
      const req = JSON.parse(line.toString())
      if (req.action === 'console') {
        commands.push(req.command)
        screen.inWorld = false
      }
      socket.end(JSON.stringify({ state: 'running', pid: process.pid, cursor: 0, dispatched: true }) + '\n')
    })
  })
  server.listen(path)
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    await rm(dirname(path), { recursive: true, force: true })
  })
  await writeJson(join(s.dir, 'runtime.json'), { dir: s.dir, token, supervisor: process.pid, phase: 'live', pid: process.pid })
  return commands
}

test('blocks missing credentials, mismatched discovery, remote targets and redirects', async t => {
  const { client, run, target, calls, behavior, config } = await fixture(t)
  for (const override of [{ token: '' }, { token: 'different' }, { player: 'Other' },
    { side: 'dedicated_server' }, { url: 'http://127.0.0.1:9999@invalid.example:80' }]) {
    await writeJson(client.discovery, { ...target, ...override })
    await assert.rejects(run('join'), { code: 3 })
  }
  assert.deepEqual(calls, [])
  await writeJson(client.discovery, target)
  behavior.redirect = true
  await assert.rejects(run('chat', ['do not send']), { code: 3 })
  assert.equal(calls.length, 1)
  await writeJson(client.config, { ...config, requireAuth: false })
  await assert.rejects(run('status'), { code: 2 })
  assert.equal(calls.length, 1)
})

test('join sends no credentials when discovery disagrees with the configured port or listener PID', async t => {
  const { home, client, run, target, calls, screen, config } = await fixture(t)
  Object.assign(screen, { inWorld: false, canJoin: true, screen: 'disconnected' })
  await writeJson(client.config, { ...config, port: config.port - 1 })
  await assert.rejects(run('join'), { code: 3, message: /configured loopback host and port/ })
  assert.deepEqual(calls, [])
  await writeJson(client.config, config)
  client.discovery = join(home, process.ppid + '.json')
  await writeJson(client.discovery, { ...target, pid: process.ppid })
  await assert.rejects(run('join'), { code: 3, message: /Cannot verify MCPFabric listener/ })
  assert.deepEqual(calls, [])
})

test('only joins by explicit ID, verifies live player and world, leaves through the matching console', async t => {
  const f = await fixture(t)
  const { screen, calls, info, run, s } = f
  const commands = await supervisor(t, f)
  Object.assign(screen, { inWorld: false, canJoin: true, screen: 'disconnected' })
  assert.equal((await run('status')).inWorld, false)
  assert.equal((await run('join')).worldId, worldId)
  await run('join')
  assert.deepEqual(calls.filter(c => c.method === 'session.join'), [{ method: 'session.join', params: { worldId } }])
  info.player = 'Other'
  await assert.rejects(run('leave'), { code: 3, details: { expectedWorldId: worldId } })
  assert.deepEqual(commands, [])
  info.player = name
  s.port++
  const mismatch = { code: 3, message: 'Expected ' + name + ' on 127.0.0.1:' + s.port }
  await assert.rejects(run('chat', ['/list']), mismatch)
  await assert.rejects(run('join'), mismatch)
  assert.ok(!calls.some(c => c.method === 'chat.send'))
  s.port--
  assert.equal((await run('leave')).inWorld, false)
  assert.deepEqual(commands, ['minecraft:kick ' + name + ' Playtest'])
})

test('menu, slot boundaries, slash commands and screenshot files', async t => {
  const { s, run, calls } = await fixture(t)
  assert.deepEqual((await run('menu')).menu, { open: true, size: 9, title: 'Rewards' })
  await assert.rejects(run('click', ['-1']), { code: 2 })
  await assert.rejects(run('click', ['9']), { code: 3 })
  await run('click', ['8'])
  await run('close')
  await assert.rejects(run('chat', ['hi\n/list']), { code: 2 })
  await run('chat', ['/list'])
  const { screenshot } = await run('screenshot')
  assert.equal(dirname(String(screenshot)), join(s.dir, 'artifacts'))
  assert.match(String(screenshot), /\.jpg$/)
  assert.equal(await readFile(String(screenshot), 'utf8'), 'test')
  assert.deepEqual(calls.filter(c => ['container.click', 'container.close', 'chat.send'].includes(c.method)), [
    { method: 'container.click', params: { slot: 8 } }, { method: 'container.close', params: {} },
    { method: 'chat.send', params: { message: '/list' } },
  ])
})

test('CLI uses the installed runner, repeatable params, clean JSON and only the configured bridge', async t => {
  const f = await fixture(t)
  await supervisor(t, f)
  const { home, s, client } = f
  await writeJson(join(home, 'config.json'), { client })
  await mkdir(join(s.server, 'plugins'), { recursive: true })
  await writeFile(join(s.server, 'plugins/Demo.jar'), 'demo')
  await writeJson(join(s.dir, 'release.json'), {
    plugins: [{ name: 'Demo', version: '1', sha256: digest('demo') }],
    paper: { version: '26.4.1', build: 94, sha256: digest('paper') }, ready: [],
  })
  await writeFile(join(home, 'a.mctest.js'), 'test("params", () => { expect(params.a).toBe("b=c"); expect(params.d).toBe("e") })')
  await writeFile(join(home, 'b.mctest.js'), 'test("menu", async () => { console.log("guest"); expect((await mc.container_state()).title).toBe("Rewards") })')
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath,
    [cli, 'test', 'a.mctest.js', 'b.mctest.js', '--param', 'a=b=c', '--param', 'd=e', '--json'], {
      cwd: home, env: { PLAYTEST_HOME: home, MCPFABRIC_URL: 'http://invalid.example', MCPFABRIC_TOKEN: 'invalid' },
    })
  const result = JSON.parse(stdout)
  assert.equal(result.ok, true)
  assert.equal(result.summary.passed, 2)
  assert.equal(dirname(result.artifacts), join(s.dir, 'artifacts'))
  assert.deepEqual(JSON.parse(await readFile(result.report, 'utf8')).summary, result.summary)
})

test('a passing file cannot hide an empty scenario or a world change on the last call', async t => {
  const { run, home, behavior } = await fixture(t)
  const file = join(home, 'first.mctest.js')
  const empty = join(home, 'critical.mctest.js')
  await writeFile(file, 'test("chat", async () => { await mc.send_chat({ message: "done" }) })')
  await writeFile(empty, '// no registered tests')
  await assert.rejects(run('test', [file, empty]), { code: 2, message: /critical.mctest.js/ })
  behavior.switchAfterChat = true
  await assert.rejects(run('test', [file]), { code: 3, message: /after the test/ })
})

test('runner keeps failure context and screenshots', async t => {
  const { run, home } = await fixture(t)
  const file = join(home, 'failure.mctest.js')
  await writeFile(file, 'test("failure", () => { expect(1).toBe(2) })')
  const failure = await run('test', [file]).catch(e => e)
  assert.ok(failure instanceof Failure)
  assert.equal(failure.code, 1)
  const report = JSON.parse(await readFile(String(failure.details.report), 'utf8'))
  const files: string[] = report.results[0].attempts[0].artifacts
  const dir = dirname(files[0])
  assert.ok(dir.startsWith(failure.details.artifacts + '/'))
  assert.deepEqual(files.sort(), [join(dir, 'context.json'), join(dir, 'screenshot.jpg')])
  const context = JSON.parse(await readFile(files[0], 'utf8'))
  assert.equal(context.test, 'failure')
  assert.equal(context.screen.inWorld, true)
  assert.equal(await readFile(files[1], 'utf8'), 'test')
})

test('concurrent scenario calls recheck identity after the prior action completes', async t => {
  const { run, home, behavior, calls } = await fixture(t)
  const file = join(home, 'concurrent.mctest.js')
  behavior.switchAfterChat = true
  await writeFile(file, 'test("switch", async () => { await Promise.all([mc.send_chat({ message: "one" }), mc.send_chat({ message: "two" })]) })')
  await assert.rejects(run('test', [file]), { code: 3, message: /Expected FixturePlayer/ })
  assert.deepEqual(calls.slice(calls.findIndex(c => c.method === 'chat.send')), [
    { method: 'chat.send', params: { message: 'one' } }, { method: 'session.info', params: {} },
  ])
})

test('a scenario cannot bypass the world guard even by catching the error', async t => {
  const { run, home, calls } = await fixture(t)
  const file = join(home, 'rejoin.mctest.js')
  await writeFile(file, 'test("rejoin", async () => { try { await mc.join_world({ worldId: "mp:other" }) } catch {} })')
  await assert.rejects(run('test', [file]), { code: 3, message: /cannot switch worlds/ })
  assert.ok(!calls.some(c => c.method === 'session.join'))
})

test('client lock spans scenario sleep and is released on the absolute deadline', { timeout: 8000 }, async t => {
  const { run, home, calls, started } = await fixture(t)
  const file = join(home, 'sleep.mctest.js')
  await writeFile(file, `test("sleep", async () => {
    await mc.container_state()
    await mc.sleep(10000)
    await mc.send_chat({ message: "late" })
  })`)
  // Advance the parent deadline only after the guest reaches its first action.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = assert.rejects(run('test', [file], 5000), { code: 4, message: /Player operation timed out/ })
  try {
    await Promise.race([started, pending])
    assert.ok(calls.some(c => c.method === 'container.state'))
    await assert.rejects(run('chat', ['concurrent'], 200), { code: 4, message: /waiting for lock: client:/ })
  } finally {
    t.mock.timers.tick(5000)
    await pending
    t.mock.timers.reset()
  }
  assert.ok(!calls.some(c => c.method === 'chat.send'))
  assert.equal((await run('status')).inWorld, true)
})
