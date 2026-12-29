import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Failure, locked, readJson, remaining, writeJson, type Machine, type Release, type Session } from './core.ts'
import { byId, projectRoot, removeSession, select, sessionKey, sessions } from './sessions.ts'
import { provision } from './paper.ts'
import { requireSupportedPaper } from './paper-settings.ts'
import { project, stage, install, verifyInstalled, releaseSchema } from './project.ts'
import { status, launch, stop, consoleCommand, logs } from './runtime.ts'
import { assertFixtureClean, fixture } from './fixture.ts'
import { player } from './client.ts'

export interface Command {
  id?: string
  command: string
  args: string[]
  name: string
  project?: string
  offline: boolean
  exclusive: boolean
  deadline: number
  expect?: string
  lines: number
  since?: number
  olderThan: number
  apply: boolean
  params: string[]
}

async function release(s: Session) {
  const path = join(s.dir, 'release.json')
  const record = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!record) {
    const files = await readdir(s.server).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!files?.length) return
    throw new Failure(3, 'Missing deployment record. Inspect the server data before using reset: ' + path)
  }
  const result = releaseSchema.safeParse(record.isFile() ? await readJson(path).catch(() => null) : null)
  if (!result.success) throw new Failure(3, 'Invalid or interrupted deployment. Inspect before using reset: ' + path)
  return result.data satisfies Release
}

async function describe(s: Session) {
  const info = await status(s)
  const record = await release(s)
  if (record) await verifyInstalled(s, record.plugins)
  else if (info.state === 'running') throw new Failure(3, 'Running server has no deployment record.')
  return { ...s, ...record, ...info }
}

async function checkRunning(s: Session) {
  const info = await describe(s)
  if (info.state !== 'running' || !info.paper) throw new Failure(3, 'Start the server first')
  requireSupportedPaper(info.paper)
  return info
}

function withoutClient<T>(m: Machine, id: string, deadline: number, action: () => Promise<T>) {
  return locked(m.home, 'fixture:' + id, deadline, action, 'A fixture client is active. Finish its workflow first.')
}

async function prune(m: Machine, cmd: Command) {
  const eligible: string[] = []
  const blocked: { id: string; reason: string }[] = []
  const before = Date.now() - cmd.olderThan * 86400000
  for (const item of await sessions(m.home)) {
    const key = sessionKey(item.root, item.name)
    try {
      await locked(m.home, key, cmd.deadline, async () => {
        const s = await byId(m.home, item.id)
        if ((await stat(s.dir)).mtimeMs > before) return
        if ((await status(s)).state !== 'stopped') return
        await withoutClient(m, key, cmd.deadline, async () => {
          await assertFixtureClean(s)
          if ((await describe(s)).state !== 'stopped') return
          remaining(cmd.deadline)
          if (cmd.apply) await removeSession(m.home, s)
          eligible.push(s.id)
        })
      })
    } catch (error) {
      blocked.push({ id: item.id, reason: error instanceof Error ? error.message : String(error) })
      if (error instanceof Failure && error.code === 4) {
        throw new Failure(4, error.message, cmd.apply ? { removed: eligible, blocked } : { candidates: eligible, blocked })
      }
    }
  }
  if (!cmd.apply) return { candidates: eligible, blocked, hint: 'Run prune --apply to delete matching stopped sessions.' }
  if (blocked.length) throw new Failure(3, 'Some sessions could not be pruned. Inspect blocked entries.', { removed: eligible, blocked })
  return { removed: eligible, blocked }
}

async function run(m: Machine, s: Session, cmd: Command) {
  const { command, args, deadline } = cmd
  switch (command) {
    case 'status': return describe(s)
    case 'logs': return logs(s, cmd.lines, cmd.since)
    case 'console':
      await checkRunning(s)
      return consoleCommand(s, args[0], cmd.expect, deadline)
    case 'stop': return stop(s, deadline)
    case 'destroy':
      await stop(s, deadline)
      await removeSession(m.home, s)
      return { destroyed: s.id }
    case 'test':
    case 'player': {
      await checkRunning(s)
      const action = command === 'test' ? 'test' : args.shift()!
      switch (action) {
        case 'test': case 'status': case 'join': case 'leave': case 'chat':
        case 'menu': case 'click': case 'close': case 'screenshot':
          return player(m, s, { action, args, params: cmd.params }, deadline)
        default: throw new Failure(2, 'Unknown player action. See playtest help.')
      }
    }
  }
  if (!m.eula) throw new Failure(2, 'If you accept the Minecraft EULA, set PLAYTEST_EULA=true or enable eula in config.json')
  const state = (await status(s)).state
  if (state !== 'stopped' && state !== 'running') throw new Failure(3, 'Session is ' + state + '. Check status and logs.')
  if (command === 'start' && state === 'running') return checkRunning(s)
  let next = command === 'reset' ? undefined : await release(s)
  if (next) requireSupportedPaper(next.paper)
  if (command === 'restart') {
    if (!next) throw new Failure(3, 'Nothing deployed. Run start first.')
    await verifyInstalled(s, next.plugins)
  } else {
    const config = await project(s.root)
    if (next && next.paper.sha256 !== config.paper.sha256) {
      throw new Failure(3, 'Paper changed. Use a new session or reset to discard the old world.')
    }
    const plugins = await locked(m.home, 'build:' + s.root, deadline, () => stage(m, s, config, deadline))
    remaining(deadline)
    next = { paper: config.paper, ready: config.ready, plugins }
  }
  await provision(m, s, next.paper, deadline, {
    fresh: command === 'reset',
    async beforeInstall() {
      if (state === 'running') await stop(s, deadline)
      remaining(deadline)
      if (command === 'reset') await writeJson(join(s.dir, 'release.json'), { resetting: true })
    },
  })
  if (command !== 'restart') {
    await install(s)
    await writeJson(join(s.dir, 'release.json'), next)
  }
  await verifyInstalled(s, next.plugins)
  await launch(m, s, next.ready, deadline, next.plugins)
  return describe(s)
}

export async function execute(m: Machine, cmd: Command) {
  if (cmd.command === 'list') {
    const entries = await sessions(m.home)
    return { sessions: await Promise.all(entries.map(s => describe(s).catch((error: Error) =>
      ({ ...s, state: 'unknown', reason: error.message })))) }
  }
  if (cmd.command === 'prune') return prune(m, cmd)
  const target = cmd.id ? await byId(m.home, cmd.id) : undefined
  const root = target?.root ?? await projectRoot(cmd.project)
  const name = target?.name ?? cmd.name
  const key = sessionKey(root, name)
  const create = cmd.command === 'start'
  if (create) {
    if (process.env.PLAYTEST_FIXTURE_TOKEN) throw new Failure(3, 'Use restart inside a client workflow.')
    await project(root)
    if (!m.eula) throw new Failure(2, 'If you accept the Minecraft EULA, set PLAYTEST_EULA=true or enable eula in config.json')
  }
  // Reopen the exact generation under the name lock, even if its checkout has moved.
  const choose = () => cmd.id
    ? byId(m.home, cmd.id, !['status', 'logs', 'stop', 'destroy'].includes(cmd.command))
    : select(m.home, root, name, cmd.deadline, create ? cmd : undefined)
  if (cmd.command === 'client') {
    return withoutClient(m, key, cmd.deadline, async () => {
      const s = await locked(m.home, key, cmd.deadline, choose)
      await checkRunning(s)
      return fixture(m, s, cmd.args, cmd.deadline)
    })
  }
  return locked(m.home, key, cmd.deadline, async () => {
    const s = await choose()
    try {
      if (cmd.command === 'status' || cmd.command === 'logs') return await run(m, s, cmd)
      const mutate = async () => {
        await assertFixtureClean(s)
        return run(m, s, cmd)
      }
      if (process.env.PLAYTEST_FIXTURE_TOKEN && !['destroy', 'reset'].includes(cmd.command)) return await mutate()
      return await withoutClient(m, key, cmd.deadline, mutate)
    } catch (error) {
      if (error instanceof Failure) error.details = { id: s.id, dir: s.dir, ...error.details }
      throw error
    }
  })
}
