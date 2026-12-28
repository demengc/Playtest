import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { Failure, locked, readJson, remaining, writeJson, type Machine, type Session } from './core.ts'
import type { Setup } from './fixture-setup.ts'

const busy = 'Fixture workflow active'

// The lock proves the owner is still running. The token ties that lock to this
// workflow so a surviving command cannot borrow a later workflow's authority.
export async function assertFixtureClean(s: Session) {
  const marker = join(s.dir, 'fixture.json')
  const token = process.env.PLAYTEST_FIXTURE_TOKEN
  const entry = await lstat(marker).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!entry && !token) return
  if (entry?.isFile() && token && process.env.PLAYTEST_SESSION_ID === s.id) {
    const active = await locked(s.dir, 'workflow', Date.now() + 1000, async () => false, busy)
      .catch(error => error instanceof Failure && error.message === busy)
    const record = await readJson(marker).catch(() => null) as { token?: string } | null
    if (active && record?.token === token) return
  }
  throw new Failure(3, 'Fixture active or shutdown unconfirmed. Inspect the fixture before modifying this session.',
    { marker, shutdownConfirmed: false })
}

// Stop pending downloads and bridge checks before removing their game directory.
async function setup(job: Setup, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted()
  remaining(job.deadline)
  const worker = new Worker(new URL('./fixture-setup.ts', import.meta.url), { workerData: job })
  try {
    const [reply] = await Promise.race([
      once(worker, 'message', { signal }),
      once(worker, 'exit', { signal }).then(() => { throw new Failure(1, 'Fixture setup exited without a result') }),
    ])
    if (reply.error) throw new Failure(reply.error.code, reply.error.message, reply.error.details)
    return reply.result
  } finally {
    await worker.terminate()
  }
}

// A detached leader can exit while its descendants still own the group.
async function terminate(child: ChildProcess | undefined, grace: number) {
  if (!child?.pid) return
  const group = -child.pid
  let denied: NodeJS.Signals | 0 | undefined
  function signal(name: NodeJS.Signals | 0) {
    try {
      return process.kill(group, name)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return false
      // A group exiting on macOS can briefly deny probes. Only ESRCH confirms exit.
      if (code === 'EPERM') {
        denied ??= name
        return true
      }
      throw error
    }
  }
  try {
    for (const name of ['SIGTERM', 'SIGKILL'] as const) {
      if (!signal(denied !== undefined ? 0 : name)) return
      const until = performance.now() + (name === 'SIGTERM' ? grace : 2000)
      do {
        await sleep(25)
        if (!signal(0)) return
      } while (performance.now() < until)
    }
    if (denied !== undefined) {
      throw new Error('Permission denied on signal ' + denied + ' to process group ' + child.pid + '. Exit still unconfirmed.')
    }
    throw new Error('Process group ' + child.pid + ' still exists after SIGKILL')
  } finally {
    child.unref()
  }
}

export async function fixture(m: Machine, s: Session, args: string[], deadline: number) {
  const [name, program, ...argv] = args
  if (!s.offline) throw new Failure(3, 'Synthetic clients require a session started with --offline')
  if (!/^[a-zA-Z0-9_]{1,16}$/.test(name) || !program) throw new Failure(2, 'Use client PLAYER -- PROGRAM [ARGS...]')
  const log = join(s.dir, 'client.log')
  const marker = join(s.dir, 'fixture.json')
  let game: string | undefined
  let marked = false
  let client: ChildProcess | undefined
  let command: ChildProcess | undefined
  let failure: Failure | undefined
  const abort = new AbortController()
  const { signal } = abort
  const cancel = () => abort.abort(new Failure(1, 'Interrupted'))
  const closed = () => abort.abort(new Failure(1, 'Minecraft closed before the workflow finished'))
  const timer = setTimeout(() => abort.abort(new Failure(4, 'Client workflow timed out')), remaining(deadline))
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    await assertFixtureClean(s)
    if (process.platform !== 'darwin' || (await readJson(join(s.dir, 'release.json')) as { paper: {version: string} }).paper.version !== '26.4.1') {
      throw new Failure(2, 'The bundled fixture launcher requires macOS and Minecraft 26.4.1')
    }
    game = await mkdtemp(join(m.home, 'client-'))
    const job = { m, s, game, name, deadline }
    const java = await setup(job, signal)
    signal.throwIfAborted()
    const record = { game, owner: process.pid, token: randomUUID() }
    await writeFile(marker, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    marked = true
    const file = await open(log, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600)
    try {
      signal.throwIfAborted()
      remaining(deadline)
      client = spawn(m.java, java, { cwd: game, detached: true, stdio: ['ignore', file.fd, file.fd] })
      client.once('error', error => abort.abort(error))
      client.once('exit', closed)
    } finally {
      await file.close()
    }
    const discovery = join(game, '.mcpfabric/bridges/' + client.pid + '.json')
    const config = join(game, 'config/mcpfabric.config.json')
    const identity = { discovery, config, player: name }
    const groups = { ...record, client: client.pid }
    await writeJson(marker, groups)
    await setup({ ...job, identity }, signal)
    await locked(s.dir, 'workflow', deadline, async () => {
      signal.throwIfAborted()
      command = spawn(program, argv, {
        cwd: s.root, detached: true, stdio: ['ignore', 2, 2],
        env: { ...process.env, PLAYTEST_SESSION: s.name, PLAYTEST_PROJECT: s.root, PLAYTEST_SESSION_ID: s.id,
          PLAYTEST_FIXTURE_TOKEN: record.token, PLAYTEST_CLIENT: JSON.stringify(identity) },
      })
      command.once('error', error => abort.abort(error))
      await writeJson(marker, { ...groups, workflow: command.pid })
      signal.throwIfAborted()
      if (command.exitCode === null && !command.signalCode) await once(command, 'exit', { signal })
      if (command.exitCode !== 0) throw new Failure(1, 'Client workflow failed', { exitCode: command.exitCode })
      remaining(deadline)
    })
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error
    failure = reason instanceof Failure ? reason : new Failure(1, String(reason))
  } finally {
    clearTimeout(timer)
    client?.off('exit', closed)
    try {
      const results = await Promise.allSettled([terminate(command, 250), terminate(client, 5000)])
      const errors = results.flatMap(r => r.status === 'rejected' ? [String(r.reason)] : [])
      const shutdownConfirmed = !errors.length
      if (shutdownConfirmed) {
        if (marked) await rm(marker).catch(error => errors.push(String(error)))
        if (game) await rm(game, { recursive: true, force: true }).catch(error => errors.push(String(error)))
      }
      if (!failure && signal.aborted) failure = signal.reason
      if (errors.length) {
        failure ??= new Failure(3, shutdownConfirmed ? 'Fixture cleanup failed' : 'Fixture shutdown unconfirmed')
        failure.details = { ...failure.details, marker, game, cleanupErrors: errors }
      }
      if (failure) failure.details = { log, shutdownConfirmed, ...failure.details }
    } finally {
      process.off('SIGINT', cancel)
      process.off('SIGTERM', cancel)
    }
  }
  if (failure) throw failure
  return { player: name, id: s.id, log, shutdownConfirmed: true }
}
