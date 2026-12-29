import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants, closeSync, fstatSync, mkdirSync, openSync, readSync, rmdirSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import { digest, remaining, writeJson, type Session, type Status } from './core.ts'

export interface Start {
  s: Session
  java: string
  token: string
  ready: string[]
  plugins: { name: string; version: string }[]
  deadline: number
}

export interface Request {
  action: 'status' | 'console' | 'stop'
  deadline: number
  command?: string
}

export interface Reply extends Status {
  dispatched?: boolean | 'unknown'
  error?: string
  code?: 1 | 3 | 4
}

export function socketPath(token: string, dir: string, supervisor: number) {
  // Darwin limits Unix socket paths to 103 bytes, even for deep worktrees.
  return '/tmp/playtest-' + digest(JSON.stringify([dir, token, supervisor])).slice(0, 32) + '/console'
}

export function logPath(s: Session) {
  return join(s.dir, 'console.log')
}

export function reader(fd: number, cursor: number, raw = false) {
  let partial = ''
  const decoder = new StringDecoder()
  const buffer = Buffer.alloc(65536)
  return function* (end: number) {
    if (cursor > end) throw new Error('Console log truncated')
    while (cursor < end) {
      const size = readSync(fd, buffer, 0, Math.min(buffer.length, end - cursor), cursor)
      if (!size) throw new Error('Console log truncated')
      cursor += size
      const lines = (partial + decoder.write(buffer.subarray(0, size))).split(/\r?\n/)
      partial = lines.pop()!
      for (const line of lines) yield raw ? line : stripVTControlCharacters(line)
    }
  }
}

export function paperArgs(jar = 'paper.jar') {
  return ['-Xms512M', '-Xmx2G', '-jar', jar, '--nogui', '--nojline']
}

export const startupFailures = [
  /FAILED TO BIND TO PORT|Failed to start the minecraft server|Encountered an unexpected exception/i,
  /Error occurred (?:\(in the plugin loader\) )?while (?:enabling|loading|initializing)/i,
  /Could not load (?:plugin|'plugins)|Error loading plugin|Failed to enable|Failed to load plugin/i,
  /You need to agree to the EULA/i,
]

export const paperInfo = /^(?:\[\d\d:\d\d:\d\d INFO\]|(?:\[\d\d:\d\d:\d\d\] )?\[Server thread\/INFO\]): (.*)$/
export const paperDone = /^Done \(\d+(?:\.\d+)?s\)! For help, type "help"$/

function pluginList(names: string[]) {
  const missing = new Set(names)
  let count: number | undefined
  let inSection = false
  return (message: string, raw: string) => {
    if (count === undefined) {
      const header = /^ℹ Server Plugins \((\d+)\):$/.exec(message)
      if (!header) return
      count = Number(header[1])
    } else if (/^(?:Paper|Bukkit) Plugins(?: \(\d+\))?:$/.test(message)) {
      inSection = true
    } else if (inSection && /^ (?:- )?\*?[\w.-]+(?:, \*?[\w.-]+)*$/.test(message)) {
      // Paper marks disabled entries red when the terminal supports color.
      if (/\x1b\[(?:[01];)*(?:31|91|38;5;(?:9|203)|38;2;255;85;85)(?:;1)?m/.test(raw)) {
        return 'Disabled plugin in Paper response:' + message
      }
      for (const name of message.replace(/^ (?:- )?/, '').split(', ')) {
        missing.delete(name.replace(/^\*/, ''))
        count--
      }
    }
    if (count < 0) return 'Invalid Paper plugin count'
    if (count === 0) return missing.size ? 'Paper did not list: ' + [...missing].join(', ') : true
  }
}

function readiness(fd: number, signals: string[], plugins: Start['plugins']) {
  const pluginNames = plugins.map(p => p.name)
  const pending = new Set(signals)
  const missingEnable = new Set(pluginNames)
  const read = reader(fd, fstatSync(fd).size, true)
  let done = false
  let probe: ReturnType<typeof pluginList> | undefined
  let ready = false
  let reason: string | undefined
  return (end: number, stdin: NodeJS.WritableStream) => {
    if (reason) return { ready: false, reason }
    const starting = !ready
    for (const raw of read(end)) {
      const line = stripVTControlCharacters(raw)
      const message = paperInfo.exec(line)?.[1] ?? ''
      const lifecycle = /^(?:\[[^\]]+\] )?(Enabling|Disabling) ([\w.-]+) v(.+)$/.exec(message)
      if (lifecycle?.[1] === 'Disabling' && (starting || pluginNames.includes(lifecycle[2]))) {
        reason = line
        break
      }
      if (starting && startupFailures.some(pattern => pattern.test(line))) {
        reason = line
        break
      }
      if (ready) continue
      if (lifecycle?.[1] === 'Enabling') {
        const expected = plugins.find(p => p.name === lifecycle[2])
        if (expected && lifecycle[3] !== expected.version) {
          reason = 'Expected ' + expected.name + ' v' + expected.version + ', received: ' + message
          break
        }
        missingEnable.delete(lifecycle[2])
      }
      if (paperDone.test(message)) done = true
      for (const signal of pending) if (line.includes(signal)) pending.delete(signal)
      const result = probe?.(message, raw)
      if (typeof result === 'string') {
        reason = result
        break
      }
      if (result) ready = true
    }
    // Only accept a response after draining all startup output. With plain
    // consoles the list has no colors, so also require each enable log.
    if (done && !reason && !probe) {
      if (missingEnable.size) reason = 'Paper did not enable: ' + [...missingEnable].join(', ')
      else if (!pending.size && fstatSync(fd).size === end) {
        probe = pluginList(pluginNames)
        stdin.write('plugins\n', error => {
          if (error) reason = error.message
        })
      }
    }
    return { ready: ready && !reason, reason }
  }
}

function consoleHandler(token: string, pid: number, stdin: NodeJS.WritableStream, fd: number, check: ReturnType<typeof readiness>) {
  let stopping = false
  return (socket: Socket) => {
    socket.write(token + ' ' + pid + '\n')
    const input = createInterface({ input: socket })
    input.on('error', () => socket.destroy())
    input.once('line', line => {
      input.close()
      const respond = (reply: Reply) => socket.end(JSON.stringify(reply) + '\n')
      try {
        const request: Request = JSON.parse(line)
        const cursor = fstatSync(fd).size
        const { ready, reason } = check(cursor, stdin)
        const state = stopping ? 'stopping' : ready ? 'running' : 'starting'
        const info: Status = { state, pid, cursor, reason }
        if (request.action === 'status' || (request.action === 'stop' && stopping)) return respond(info)
        const command = request.action === 'stop' ? 'stop' : request.command
        if (!command?.trim() || /[\0\r\n]/.test(command) || (request.action !== 'stop' && !ready)) {
          return respond({ ...info, error: 'Invalid command or server not ready', code: 3, dispatched: false })
        }
        if (Date.now() >= request.deadline) {
          return respond({ ...info, error: 'Dispatch timed out', code: 4, dispatched: false })
        }
        if (stopping || !stdin.writable) {
          return respond({ ...info, error: 'Console unavailable', code: 3, dispatched: false })
        }
        // Snapshot immediately before writing. The reply may arrive after Java's output.
        info.cursor = fstatSync(fd).size
        stdin.write(command + '\n', error => {
          if (error) return respond({ ...info, error: error.message, code: 1, dispatched: 'unknown' })
          if (request.action === 'stop') stopping = true
          respond({ ...info, dispatched: true })
        })
      } catch {
        socket.destroy()
      }
    })
  }
}

async function supervise({ s, java, token, ready, plugins, deadline }: Start) {
  const record = (state: object) => writeJson(join(s.dir, 'runtime.json'), {
    dir: s.dir, supervisor: process.pid, token, ...state,
  })
  const path = socketPath(token, s.dir, process.pid)
  // A status poll can connect as soon as the spawning record becomes visible.
  const handler = Promise.withResolvers<ReturnType<typeof consoleHandler> | undefined>()
  const server = createServer(async socket => {
    socket.on('error', () => {})
    socket.setTimeout(5000, () => socket.destroy())
    const handle = await handler.promise
    if (!handle) socket.destroy()
    else if (!socket.destroyed) handle(socket)
  })
  let fd: number | undefined
  let created = false
  let exited: Promise<string> | undefined
  let reason: string | undefined
  try {
    mkdirSync(dirname(path), { mode: 0o700 })
    created = true
    server.listen(path)
    await once(server, 'listening')
    fd = openSync(logPath(s), constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
    const check = readiness(fd, ready, plugins)
    // If killed between spawn and recording the PID, leave a durable fence.
    await record({ phase: 'spawning' })
    remaining(deadline)
    const child = spawn(java, paperArgs(), {
      cwd: s.server, stdio: ['pipe', fd, fd],
    })
    exited = new Promise<string>(resolve => {
      child.once('error', error => {
        if (!child.pid) resolve(error.message)
      })
      child.once('exit', (code, signal) => resolve('Java exited with ' + (signal ?? 'code ' + code)))
    })
    child.stdin?.on('error', () => {})
    if (child.pid) {
      handler.resolve(consoleHandler(token, child.pid, child.stdin!, fd, check))
      await record({ phase: 'live', pid: child.pid })
    }
  } catch (error) {
    reason = String(error)
  }
  // Even on a metadata error, keep owning stdin until the child has actually exited.
  if (exited) reason = await exited
  try {
    await record({ phase: 'stopped', reason })
  } finally {
    // On spawn failure, publish the reason before disconnecting early polls.
    handler.resolve(undefined)
    server.close()
    if (created) rmdirSync(dirname(path))
    if (fd !== undefined) closeSync(fd)
  }
}

if (import.meta.main) {
  let data = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) data += chunk
  if (data) await supervise(JSON.parse(data))
}
