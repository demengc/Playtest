import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { parentPort, workerData } from 'node:worker_threads'
import { BridgeClient, BridgeError, BridgeUnreachableError } from 'mcpfabric-mcp-server/dist/bridge.js'
import type { Bridge, SessionInfo } from 'mcpfabric-mcp-server/dist/agent/body.js'
import { z } from 'zod'
import type { Job } from './client.ts'
import { directory, Failure, readJson, remaining, type Detail } from './core.ts'

const { session, client, request, artifacts, deadline }: Job = workerData
const address = '127.0.0.1:' + session.port
const discovery = z.object({
  url: z.string(), token: z.string().regex(/^\S+$/), side: z.literal('client'),
  player: z.literal(client.player), pid: z.int().positive(),
})
const config = z.object({
  requireAuth: z.literal(true), host: z.enum(['127.0.0.1', '::1', '[::1]']),
  port: z.int().min(1).max(65535), token: z.string(), worldIdKey: z.string().regex(/\S/),
})

async function verifyListener(endpoint: string, pid: number) {
  // Check the actual TCP listener before BridgeClient sends its bearer token.
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof'
  const result = await promisify(execFile)(lsof, ['-nP', '-iTCP@' + endpoint, '-sTCP:LISTEN', '-Fpn'], {
    timeout: remaining(deadline),
  }).catch(() => undefined)
  const fields = result?.stdout.split('\n').filter(line => /^[pn]/.test(line))
  if (fields?.length !== 2 || fields[0] !== 'p' + pid || fields[1] !== 'n' + endpoint) {
    throw new Failure(3, 'Cannot verify MCPFabric listener ' + endpoint + ' belongs to PID ' + pid + ' with lsof')
  }
}

async function connect() {
  const { data: target } = discovery.safeParse(await readJson(client.discovery).catch(() => undefined))
  const { data: cfg } = config.safeParse(await readJson(client.config).catch(() => undefined))
  if (!cfg) throw new Failure(2, 'Expected an authenticated loopback MCPFabric client config with port and worldIdKey')
  if (!target || basename(client.discovery) !== target.pid + '.json' || target.token !== cfg.token) {
    throw new Failure(3, 'Cannot verify the configured MCPFabric instance and player. Check the per-PID discovery file.')
  }
  const host = cfg.host === '::1' ? '[::1]' : cfg.host
  const endpoint = host + ':' + cfg.port
  if (target.url !== 'http://' + endpoint) {
    throw new Failure(3, 'MCPFabric discovery must match the configured loopback host and port')
  }
  await verifyListener(endpoint, target.pid)
  // MCPFabric 1.2.0 PerceptionHandlers.multiplayerId and OpaqueIds.of.
  const worldId = 'mp:' + createHmac('sha256', cfg.worldIdKey).update(address).digest('hex').slice(0, 16)
  const bridge = new BridgeClient(target.url, target.token, remaining(deadline))
  async function verify() {
    const info = await bridge.call<SessionInfo>('session.info')
    if (info.kind !== 'multiplayer' || info.worldId !== worldId || info.player !== client.player) {
      throw new Failure(3, 'Expected ' + client.player + ' on ' + address, { expectedWorldId: worldId })
    }
  }
  return { bridge, worldId, verify }
}

type Connection = Awaited<ReturnType<typeof connect>>

async function test({ bridge, verify }: Connection) {
  const { TestRunner, findTestFiles, displayPath } = await import('mcpfabric-mcp-server/dist/testing/runner.js')
  const { jsonReport, summarize } = await import('mcpfabric-mcp-server/dist/testing/report.js')
  await directory(artifacts)
  const report = join(artifacts, 'report.json')
  const params = Object.fromEntries(request.params.map(pair => {
    const i = pair.indexOf('=')
    return [pair.slice(0, i), pair.slice(i + 1)]
  }))
  // The runner may catch RPC errors, run cleanup or continue to another test.
  // Once identity is lost, refuse every subsequent call, including screenshots.
  let blocked: Failure | undefined
  let tail = Promise.resolve()
  const guarded: Bridge = {
    call<T>(method: string, params?: Detail) {
      // Parallel guest calls must each verify after the preceding RPC settles.
      const result = tail.then(async () => {
        if (blocked) throw blocked
        try {
          if (method === 'session.join') throw new Failure(3, 'Scenarios cannot switch worlds')
          await verify()
        } catch (error) {
          blocked = error instanceof Failure ? error : new Failure(3, 'Lost the verified player session')
          throw blocked
        }
        return bridge.call<T>(method, params)
      })
      tail = result.then(() => {}, () => {})
      return result
    },
  }
  const runner = new TestRunner(guarded, { params, artifactsDir: artifacts })
  const start = Date.now()
  const files = findTestFiles(request.args)
  const results = await runner.run(files)
  await tail
  const duration = Date.now() - start
  await writeFile(report, jsonReport(results, duration), { flag: 'wx', mode: 0o600 })
  const summary = summarize(results, duration)
  const details = { summary, report, artifacts }
  if (blocked) throw new Failure(blocked.code, blocked.message, details)
  if (summary.failed) {
    const expired = results.some(r => r.attempts.some(a =>
      a.error?.name === 'TimeoutError' || a.error?.name === 'Timeout' || a.error?.code === 'timeout'))
    throw new Failure(expired ? 4 : 1, 'MCPFabric test failed. See ' + report, details)
  }
  const executed = new Set(results.filter(r => r.status === 'passed').map(r => r.file))
  const unexecuted = files.map(displayPath).filter(file => !executed.has(file))
  if (unexecuted.length) {
    throw new Failure(2, 'No tests ran in: ' + unexecuted.join(', '), { ...details, unexecuted })
  }
  try {
    await verify()
  } catch {
    throw new Failure(3, 'Cannot confirm the expected player and world after the test.', details)
  }
  return details
}

interface Screen {
  screen: string
  inWorld: boolean
  canJoin: boolean
}

async function play(): Promise<Detail> {
  const connection = await connect()
  const { bridge, worldId, verify } = connection
  const { action, args } = request
  const screen = () => bridge.call<Screen>('screen.get')
  let state = await screen()
  const identity = { player: client.player, address, worldId }
  if (action === 'join' && state.inWorld === false) {
    if (state.canJoin === true) {
      try {
        await bridge.call('session.join', { worldId })
      } catch (error) {
        if (error instanceof BridgeError && error.code === 'not_found') {
          throw new Failure(3, 'First add ' + address + ' to the test client server list or join it via Quick Play')
        }
        throw error
      }
    }
    while (!state.inWorld) {
      await sleep(Math.min(100, remaining(deadline)))
      state = await screen()
      if (!state.inWorld && state.canJoin) throw new Failure(1, 'Client failed to join ' + address)
    }
  }
  if (state.inWorld !== true) {
    if (state.inWorld === false && (action === 'status' || action === 'leave')) {
      return { player: client.player, address, expectedWorldId: worldId, inWorld: false, screen: state.screen }
    }
    throw new Failure(3, 'Join ' + address + ' with the configured client first')
  }
  await verify()
  switch (action) {
    case 'status':
    case 'join':
      return { ...identity, inWorld: true, screen: state.screen }
    case 'chat':
      return { ...identity, chat: await bridge.call('chat.send', { message: args[0] }) }
    case 'menu':
      return { ...identity, menu: await bridge.call('container.state') }
    case 'click': {
      const slot = Number(args[0])
      const menu = await bridge.call<{ open: boolean; size: number }>('container.state')
      if (menu.open !== true || !(slot < menu.size)) throw new Failure(3, 'Slot is outside the open menu')
      await verify()
      return { ...identity, menu: await bridge.call('container.click', { slot }) }
    }
    case 'close':
      return { ...identity, close: await bridge.call('container.close') }
    case 'screenshot': {
      const shot = await bridge.call<Detail>('vision.screenshot')
      if (typeof shot.base64 !== 'string' || !shot.base64) throw new Failure(1, 'Missing screenshot data')
      const screenshot = artifacts + (shot.format === 'jpeg' || shot.format === 'jpg' ? '.jpg' : '.png')
      await writeFile(screenshot, Buffer.from(shot.base64, 'base64'), { flag: 'wx', mode: 0o600 })
      return { ...identity, screenshot }
    }
    case 'leave': {
      // MCPFabric 1.2.0 has no multiplayer leave RPC.
      const { consoleCommand } = await import('./runtime.ts')
      await verify()
      await consoleCommand(session, 'minecraft:kick ' + client.player + ' Playtest', undefined, deadline)
      while (state.inWorld) {
        await sleep(Math.min(100, remaining(deadline)))
        state = await screen()
      }
      return { ...identity, inWorld: false, screen: state.screen }
    }
    case 'test':
      return { ...identity, ...await test(connection) }
  }
}

// BridgeClient uses global fetch. Scope the redirect policy to this private worker.
const direct = globalThis.fetch
globalThis.fetch = (input, init) => {
  remaining(deadline)
  return direct(input, { ...init, redirect: 'error' })
}
try {
  parentPort!.postMessage({ result: await play() })
} catch (error) {
  let failure: Failure
  if (Date.now() >= deadline) failure = new Failure(4, 'Player operation timed out', { dispatched: 'unknown' })
  else if (error instanceof Failure) failure = error
  else if (error instanceof BridgeUnreachableError) failure = new Failure(3, 'Cannot reach configured MCPFabric bridge')
  else if (error instanceof BridgeError) {
    const code = error.code === 'timeout' ? 4 :
      ['unauthorized', 'capability_disabled', 'no_client_player', 'not_found'].includes(error.code) ? 3 : 1
    failure = new Failure(code, error.code === 'unauthorized' ? 'MCPFabric rejected the configured token' : error.message)
  } else failure = new Failure(1, String(error))
  const { code, message, details } = failure
  parentPort!.postMessage({ error: { code, message, details } })
}
