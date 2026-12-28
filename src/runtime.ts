import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { z } from 'zod'
import { Failure, readJson, remaining, writeJson, type Machine, type Session, type Status } from './core.ts'
import { logPath, reader, socketPath, type Reply, type Request, type Start } from './supervisor.ts'

const pid = z.number().int().positive().max(0x7fffffff)
const runtime = z.object({
  dir: z.string(), token: z.uuid(), supervisor: pid,
  phase: z.enum(['pending', 'spawning', 'live', 'stopped']),
  pid: pid.optional(), reason: z.string().optional(),
})
type Runtime = z.infer<typeof runtime>

async function fileSize(path: string) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (stat && !stat.isFile()) throw new Failure(3, 'Expected a regular file at ' + path)
  return stat?.size
}

export async function initializeRuntime(dir: string) {
  await writeJson(join(dir, 'runtime.json'), { dir, phase: 'stopped', token: randomUUID(), supervisor: process.pid })
}

async function owner(s: Session) {
  const path = join(s.dir, 'runtime.json')
  if (await fileSize(path) === undefined) return
  const { data } = runtime.safeParse(await readJson(path))
  if (!data || data.dir !== s.dir || (data.phase === 'live') !== !!data.pid) {
    throw new Failure(3, 'Invalid runtime record')
  }
  return data
}

// Signal zero probes existence only. PID reuse or missing permissions must block deletion.
function gone(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function request(run: Runtime, req: Request): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const timeout = remaining(req.deadline)
    const socket = createConnection(socketPath(run.token, run.dir, run.supervisor))
    const input = createInterface({ input: socket })
    let sent = false
    let settled = false
    const timer = setTimeout(() => fail(4, 'Console request timed out'), timeout)
    function fail(code: 3 | 4, message: string) {
      if (settled) return
      settled = true
      reject(new Failure(code, message, { dispatched: sent && req.action !== 'status' ? 'unknown' : false }))
      socket.destroy()
    }
    input.on('error', () => fail(3, 'Supervisor unavailable'))
    socket.once('close', () => {
      clearTimeout(timer)
      fail(3, 'Supervisor disconnected')
    })
    input.on('line', line => {
      if (settled) return
      if (!sent) {
        const [token, pid] = line.split(' ')
        if (token !== run.token || (run.pid && run.pid !== Number(pid))) return fail(3, 'Cannot verify supervisor')
        if (Date.now() >= req.deadline) return fail(4, 'Console request timed out')
        sent = true
        socket.write(JSON.stringify(req) + '\n')
        return
      }
      try {
        const reply: Reply = JSON.parse(line)
        if (!['starting', 'running', 'stopping'].includes(reply.state) || !Number.isSafeInteger(reply.cursor)) {
          return fail(3, 'Invalid supervisor status')
        }
        settled = true
        resolve(reply)
        socket.destroy()
      } catch {
        fail(3, 'Invalid supervisor response')
      }
    })
  })
}

async function inspect(s: Session, deadline: number): Promise<Status> {
  let cursor = 0
  const unknown = (reason: string): Status => ({ state: 'unknown', cursor, reason })
  try {
    const size = await fileSize(logPath(s))
    cursor = size ?? 0
    const run = await owner(s)
    if (!run) return unknown('Missing runtime record')
    if (run.phase === 'stopped') return { state: 'stopped', cursor, reason: run.reason }
    if (gone(run.supervisor)) {
      // The supervisor may have recorded a child or exit after our first read.
      const last = await owner(s)
      if (last?.token === run.token && (last.phase === 'pending' || last.phase === 'stopped' ||
          (last.phase === 'live' && last.pid && gone(last.pid)))) {
        return { state: 'stopped', cursor, reason: last.reason ?? 'Supervisor exited' }
      }
      return unknown('Supervisor exited without confirming Java exit')
    }
    if (run.phase === 'pending') return { state: 'starting', cursor }
    try {
      return await request(run, { action: 'status', deadline: Math.min(deadline, Date.now() + 1000) })
    } catch (error) {
      // Exit can race a status request. Only the durable record can confirm it.
      const last = await owner(s)
      if (last?.token !== run.token || last.phase !== 'stopped') throw error
      return { state: 'stopped', cursor: (await fileSize(logPath(s))) ?? cursor, reason: last.reason }
    }
  } catch (error) {
    return unknown(String(error))
  }
}

export async function status(s: Session): Promise<Status> {
  return inspect(s, Date.now() + 1000)
}

async function pause(deadline: number) {
  await sleep(Math.min(50, remaining(deadline)))
  remaining(deadline)
}

export async function launch(m: Machine, s: Session, ready: string[], deadline: number, plugins: Start['plugins'] = []) {
  if ((await inspect(s, deadline)).state !== 'stopped') throw new Failure(3, 'Cannot launch over an active or unknown session')
  remaining(deadline)
  const token = randomUUID()
  const child = spawn(process.execPath, [fileURLToPath(new URL('./supervisor.ts', import.meta.url))], {
    detached: true, stdio: ['pipe', 'ignore', 'ignore'],
  })
  child.once('error', () => {})
  child.stdin.on('error', () => {})
  child.unref()
  try {
    if (!child.pid) throw new Failure(1, 'Cannot start supervisor')
    // EOF without the launch payload is inert if the CLI dies before publishing ownership.
    await writeJson(join(s.dir, 'runtime.json'), { dir: s.dir, supervisor: child.pid, token, phase: 'pending' })
    remaining(deadline)
    child.stdin.end(JSON.stringify({ s, token, ready, plugins, deadline, java: m.java } satisfies Start))
  } catch (error) {
    child.stdin.destroy()
    throw error
  }
  for (;;) {
    await pause(deadline)
    const info = await inspect(s, deadline)
    remaining(deadline)
    if (info.state === 'running') return info
    if (info.state === 'unknown') throw new Failure(3, info.reason ?? 'Cannot verify supervisor')
    if (info.state !== 'starting' || info.reason) {
      throw new Failure(1, info.reason ?? 'Server failed to start', { cursor: info.cursor })
    }
  }
}

export async function stop(s: Session, deadline: number): Promise<Status> {
  let sent = false
  for (;;) {
    const info = await inspect(s, deadline)
    remaining(deadline)
    if (info.state === 'stopped') return info
    if (info.state === 'unknown') throw new Failure(3, info.reason ?? 'Cannot verify supervisor')
    if (!sent && info.pid && info.state !== 'stopping') {
      const run = await owner(s)
      if (!run) throw new Failure(3, 'Missing runtime record')
      const result = await request(run, { action: 'stop', deadline })
      if (result.error) throw new Failure(result.code ?? 1, result.error)
      sent = true
    }
    await pause(deadline)
  }
}

export async function consoleCommand(s: Session, command: string, expect: string | undefined, deadline: number) {
  let dispatched: boolean | 'unknown' = false
  let since: number | undefined
  try {
    if (!command.trim() || /[\0\r\n]/.test(command)) throw new Failure(2, 'Provide a single nonempty console line')
    if (expect === '') throw new Failure(2, 'Provide nonempty text for --expect')
    remaining(deadline)
    const run = await owner(s)
    if (!run || run.phase !== 'live') throw new Failure(3, 'Server is not running')
    const result = await request(run, { action: 'console', command, deadline })
    dispatched = result.dispatched ?? 'unknown'
    if (result.error || dispatched !== true) throw new Failure(result.code ?? 1, result.error ?? 'Console write failed')
    since = result.cursor
    if (expect === undefined) return { dispatched, since, cursor: since }
    const file = await open(logPath(s), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const read = reader(file.fd, since)
      for (;;) {
        const info = await inspect(s, deadline)
        remaining(deadline)
        for (const line of read(info.cursor)) {
          if (line.includes(expect)) return { dispatched, since, matched: line, cursor: info.cursor }
        }
        if (info.state !== 'running') {
          throw new Failure(info.state === 'unknown' ? 3 : 1, info.reason ?? 'Server stopped while waiting for output')
        }
        await pause(deadline)
      }
    } finally {
      await file.close()
    }
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure(1, String(error))
    failure.details = { dispatched, ...failure.details }
    if (since !== undefined) failure.details.since = since
    throw failure
  }
}

export async function logs(s: Session, lines: number, since = 0) {
  const path = logPath(s)
  const cursor = (await fileSize(path)) ?? 0
  if (since > cursor) throw new Failure(2, 'Cursor exceeds current log size', { cursor })
  if (cursor === since) return { lines: [], cursor }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const chunks: Buffer[] = []
    let end = cursor
    let breaks = 0
    while (end > since && breaks <= lines) {
      const block = Buffer.alloc(Math.min(65536, end - since))
      end -= block.length
      const { bytesRead } = await file.read(block, 0, block.length, end)
      if (bytesRead !== block.length) throw new Failure(1, 'Console log truncated')
      chunks.push(block)
      for (const byte of block) if (byte === 10) breaks++
    }
    const output = Buffer.concat(chunks.reverse()).toString().split(/\r?\n/)
    if (!output.at(-1)) output.pop()
    return { lines: output.slice(-lines).map(stripVTControlCharacters), cursor }
  } finally {
    await file.close()
  }
}
