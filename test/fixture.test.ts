import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { writeJson, type Session } from '../src/core.ts'
import { assertFixtureClean } from '../src/fixture.ts'

const source = new URL('../src/fixture.ts', import.meta.url).href
const hooks = `
import { registerHooks } from 'node:module'
Object.defineProperty(process, 'platform', { value: 'darwin' })
registerHooks({
  resolve(name, context, next) {
    if (name === './download.ts') return {
      shortCircuit: true,
      url: 'data:text/javascript,' + encodeURIComponent(\`
        import { writeFileSync } from 'node:fs'
        export async function download(m) {
          if (process.env.DELAY) {
            writeFileSync('preparing', '')
            await new Promise(resolve => setTimeout(resolve, 10000))
            writeFileSync('late', '')
          }
          return m.java
        }
      \`),
    }
    if (name === './client.ts') return {
      shortCircuit: true,
      url: "data:text/javascript,export const player = () => ({ inWorld: true, screen: 'none' })",
    }
    return next(name, context)
  }
})
`
const launcher = `
import { fixture } from '${source}'
import { readFileSync } from 'node:fs'
const { m, s } = JSON.parse(readFileSync('args.json'))
if (process.env.DENY) {
  const kill = process.kill
  let probes = 0
  process.kill = (pid, signal) => {
    if (pid === -Number(readFileSync('workflow'))) {
      if (process.env.DENY === 'probe') {
        if (signal === 'SIGTERM') return true
        if (signal === 'SIGKILL') throw new Error('Escalated despite uncertain ownership')
        if (probes++ === 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
        return true
      }
      if (process.env.DENY === 'transient' && probes++ > 1) return kill(pid, signal)
      if (['transient', 'permanent'].includes(process.env.DENY)) {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
      }
      if (process.env.DENY === 'stuck') return true
      throw new Error('Cannot signal workflow')
    }
    return kill(pid, signal)
  }
}
try {
  const deadline = Date.now() + (process.env.TIMEOUT ? 1000 : 15000)
  console.log(JSON.stringify(await fixture(m, s, ['Tester', process.execPath, 'workflow.mjs'], deadline)))
} catch (error) {
  console.log(JSON.stringify({ code: error.code, message: error.message, ...error.details }))
}
`
const workflow = `
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { assertFixtureClean } from '${source}'
const { s } = JSON.parse(readFileSync('args.json'))
await assertFixtureClean(s)
writeFileSync('workflow', String(process.pid))
writeFileSync('env', JSON.stringify([process.env.PLAYTEST_SESSION_ID, process.env.PLAYTEST_FIXTURE_TOKEN]))
if (process.env.DENY) process.exit(process.env.DENY === 'transient' ? 0 : 7)
spawn(process.execPath, ['-e', \`
  const fs = require('node:fs')
  process.on('SIGTERM', () => {})
  fs.writeFileSync('ready', String(process.pid))
  setTimeout(() => fs.writeFileSync('late', ''), 1000)
\`], { stdio: 'ignore' }).unref()
while (!existsSync('ready')) await sleep(10)
if (process.env.INTERRUPT) await sleep(10000)
`

async function run(t: TestContext, flags: Record<string, string>) {
  const home = await mkdtemp(join(tmpdir(), 'playtest-fixture-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const m = { home, cache: home, java: join(home, 'java'), eula: true }
  const s: Session = { id: 'generation', name: 'gui', root: home, dir: home, server: join(home, 'server'), port: 25000, offline: true }
  const version = join(home, 'versions/26.4.1')
  await mkdir(version, { recursive: true })
  await writeJson(join(version, '26.4.1.json'), { libraries: [], assetIndex: { id: 'test' } })
  await writeFile(join(version, '26.4.1.jar'), '')
  await writeJson(join(home, 'release.json'), { paper: { version: '26.4.1' } })
  await writeJson(join(home, 'args.json'), { m, s })
  await writeFile(m.java, `#!/bin/sh
if [ -n "$QUIT" ]; then
  sleep 5 &
  echo $! > ../client
  exit 1
fi
echo $$ > ../client
mkdir -p .mcpfabric/bridges
echo '{"player":"Tester"}' > .mcpfabric/bridges/$$.json
exec sleep 20
`, { mode: 0o700 })
  await writeFile(join(home, 'hooks.mjs'), hooks)
  await writeFile(join(home, 'launch.mjs'), launcher)
  await writeFile(join(home, 'workflow.mjs'), workflow)
  const child = spawn(process.execPath, ['--import', './hooks.mjs', 'launch.mjs'], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, PLAYTEST_MINECRAFT: home, ...flags }, timeout: 20000,
  })
  let out = ''
  let err = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  const done = once(child, 'close')
  const file = (path: string) => readFile(join(home, path), 'utf8')
  if (flags.INTERRUPT) {
    const until = Date.now() + 6000
    while (child.exitCode === null && Date.now() < until && !(await readdir(home)).includes(flags.DELAY ? 'preparing' : 'ready')) {
      await sleep(10)
    }
    child.kill(flags.INTERRUPT as NodeJS.Signals)
  }
  const [code] = await done
  assert.equal(code, 0, out + err)
  const result = JSON.parse(out)
  return { home, s, file, result }
}

function gone(pid: number) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}

async function checkStaleWorkflow({ home, s, file }: Awaited<ReturnType<typeof run>>) {
  const [id, token] = JSON.parse(await file('env'))
  assert.equal(id, s.id)
  const stale = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { assertFixtureClean } from '${source}'
     await assertFixtureClean(${JSON.stringify(s)}).then(() => process.exit(1), e => process.exit(e.code))`],
  { cwd: home, env: { HOME: home, PLAYTEST_SESSION_ID: id, PLAYTEST_FIXTURE_TOKEN: token } })
  assert.equal(stale.status, 3, String(stale.stderr))
}

for (const interrupt of ['', 'SIGTERM']) {
  test('waits for a TERM-resistant grandchild on ' + (interrupt || 'successful wrapper exit'), async t => {
    const f = await run(t, { INTERRUPT: interrupt })
    const { s, file, result } = f
    assert.equal(result.shutdownConfirmed, true, JSON.stringify(result))
    if (interrupt) assert.equal(result.message, 'Interrupted')
    else assert.equal(result.id, s.id)
    gone(Number(await file('ready')))
    gone(Number(await file('client')))
    await assert.rejects(file('late'), { code: 'ENOENT' })
    await assertFixtureClean(s)
    await checkStaleWorkflow(f)
  })
}

test('SIGINT cancels slow preparation before Java starts and removes temporary files', async t => {
  const before = Date.now()
  const { home, file, result } = await run(t, { DELAY: '1', INTERRUPT: 'SIGINT' })
  assert.equal(result.message, 'Interrupted')
  assert.ok(Date.now() - before < 8000)
  assert.equal(await file('preparing'), '')
  assert.ok(!(await readdir(home)).some(name => name.startsWith('client-')))
  await assert.rejects(file('client'), { code: 'ENOENT' })
  await assert.rejects(file('late'), { code: 'ENOENT' })
})

test('a client wrapper exiting before discovery still stops its descendants', async t => {
  const { file, result } = await run(t, { QUIT: '1' })
  assert.match(result.message, /Minecraft closed/)
  assert.equal(result.shutdownConfirmed, true)
  gone(Number(await file('client')))
  await assert.rejects(file('workflow'), { code: 'ENOENT' })
})

test('uncertain workflow shutdown preserves the original failure, fences the session and stops the client', async t => {
  const f = await run(t, { DENY: '1' })
  const { file, result, s } = f
  assert.equal(result.exitCode, 7, JSON.stringify(result))
  assert.equal(result.shutdownConfirmed, false)
  assert.match(result.cleanupErrors[0], /Cannot signal workflow/)
  gone(Number(await file('client')))
  assert.equal(JSON.parse(await file('fixture.json')).workflow, Number(await file('workflow')))
  await assert.rejects(assertFixtureClean(s), { code: 3 })
  await checkStaleWorkflow(f)
})

test('shutdown stays bounded when a workflow group still appears alive after SIGKILL', async t => {
  const { file, result } = await run(t, { DENY: 'stuck' })
  assert.equal(result.shutdownConfirmed, false)
  assert.match(result.cleanupErrors[0], /still exists after SIGKILL/)
  gone(Number(await file('client')))
})

test('only confirmed group exit clears a transient macOS permission error', async t => {
  const { result, s } = await run(t, { DENY: 'transient' })
  assert.equal(result.shutdownConfirmed, true)
  assert.equal(result.id, s.id)
  await assertFixtureClean(s)
  const denied = await run(t, { DENY: 'permanent' })
  assert.equal(denied.result.shutdownConfirmed, false)
  assert.match(denied.result.cleanupErrors[0], /Permission denied/)
  await assert.rejects(assertFixtureClean(denied.s), { code: 3 })
})

test('a denied zero probe suppresses escalation until exit can be confirmed', async t => {
  const { result, s } = await run(t, { DENY: 'probe' })
  assert.equal(result.shutdownConfirmed, false)
  assert.match(result.cleanupErrors[0], /Permission denied on signal 0 to process group/)
  await assert.rejects(assertFixtureClean(s), { code: 3 })
})

test('workflow deadline cancels pending preparation and cannot start a delayed client', async t => {
  const { file, result } = await run(t, { DELAY: '1', TIMEOUT: '1' })
  assert.equal(result.code, 4)
  assert.equal(result.shutdownConfirmed, true)
  await assert.rejects(file('client'), { code: 'ENOENT' })
  await assert.rejects(file('late'), { code: 'ENOENT' })
})
