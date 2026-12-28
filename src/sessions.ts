import { randomBytes } from 'node:crypto'
import { lstat, readdir, realpath, mkdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { initializeRuntime } from './runtime.ts'
import { z } from 'zod'
import { digest, directory, Failure, locked, readJson, writeJson, type Machine, type Session } from './core.ts'

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/
const filePath = z.string().min(1).refine(isAbsolute, 'Use an absolute path')
const config = z.strictObject({
  cache: filePath.optional(),
  java: z.string().min(1).default('java'),
  eula: z.boolean().default(false),
  client: z.strictObject({
    discovery: filePath,
    config: filePath,
    player: z.string().regex(/^[a-zA-Z0-9_]{1,16}$/),
  }).optional(),
})

export async function machine(): Promise<Machine> {
  const home = resolve(process.env.PLAYTEST_HOME || join(homedir(), '.local', 'share', 'playtest'))
  await directory(home)
  const path = join(home, 'config.json')
  const data = await readJson(path).catch(error => {
    if (error.code === 'ENOENT') return {}
    throw error
  })
  if (process.env.PLAYTEST_CLIENT && data && typeof data === 'object') {
    try {
      Object.assign(data, { client: JSON.parse(process.env.PLAYTEST_CLIENT) })
    } catch {
      throw new Failure(2, 'Invalid PLAYTEST_CLIENT JSON')
    }
  }
  const result = config.safeParse(data)
  if (!result.success) throw new Failure(2, path + '\n' + z.prettifyError(result.error))
  const { cache, java, eula, client } = result.data
  return {
    home: await realpath(home), cache: cache ?? join(home, 'cache'), java, client,
    eula: process.env.PLAYTEST_EULA === 'true' || eula,
  }
}

export async function projectRoot(path?: string) {
  const cwd = await realpath(path || '.')
  if (path) return cwd
  for (let root = cwd;; root = dirname(root)) {
    if (await stat(join(root, 'playtest.json')).catch(() => false)) return root
    if (root === dirname(root) || await lstat(join(root, '.git')).catch(() => false)) return cwd
  }
}

export function sessionKey(root: string, name: string) {
  if (!namePattern.test(name)) throw new Failure(2, 'Use 1 to 40 letters, digits, _ or - for --session, starting with a letter or digit')
  return digest(root + '\0' + name).slice(0, 24)
}

const idPattern = /^[a-f0-9]{24}(?:-[a-f0-9]{24})?$/
const legacy = z.strictObject({
  format: z.literal('playtest/v1'), root: filePath, name: z.string().regex(namePattern),
  port: z.number().int().min(1024).max(65535), offline: z.boolean(),
})
const owner = z.union([legacy, legacy.extend({
  format: z.literal('playtest/v2'), id: z.string().regex(idPattern), checkout: z.string(),
})])

async function identity(root: string) {
  const entry = await lstat(root, { bigint: true })
  if (!entry.isDirectory()) throw new Failure(3, 'Expected a project directory at ' + root)
  return [entry.dev, entry.ino, entry.birthtimeNs].join(':')
}

async function inspect(home: string, id: string, requireCheckout = false): Promise<Session | undefined> {
  const dir = join(home, 'sessions', id)
  const entry = await lstat(dir).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!entry) return
  const blocked = new Failure(3, 'Cannot verify Playtest ownership of ' + dir)
  const marker = join(dir, 'owner.json')
  if (!entry.isDirectory() || !(await lstat(marker).catch(() => undefined))?.isFile()) throw blocked
  const { data } = owner.safeParse(await readJson(marker))
  if (!data) throw blocked
  const key = sessionKey(data.root, data.name)
  if (data.format === 'playtest/v1' ? id !== key : id !== data.id || !id.startsWith(key + '-')) throw blocked
  if (requireCheckout && (data.format === 'playtest/v1' || data.checkout !== await identity(data.root).catch(() => null))) {
    throw new Failure(3, 'Cannot verify the original checkout. Inspect with playtest status --id ' + id + ' or use another name.')
  }
  const server = join(dir, 'server')
  const runtime = await lstat(server).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (runtime && !runtime.isDirectory()) throw blocked
  const { root, name, offline, port } = data
  return { id, root, name, offline, port, dir, server }
}

export async function sessions(home: string) {
  const dir = join(home, 'sessions')
  await directory(dir)
  const ids = (await readdir(dir)).filter(id => idPattern.test(id))
  const list: Session[] = []
  for (const id of ids) {
    const session = await inspect(home, id).catch((error) => {
      console.error(error.message)
      return undefined
    })
    if (session) list.push(session)
  }
  return list
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createServer()
    socket.once('error', reject)
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address()
      socket.close()
      if (!address || typeof address === 'string') reject(new Failure(1, 'No loopback port available'))
      else resolve(address.port)
    })
  })
}

// Caller holds the session lock. Keep port reservations across stops for client reconnects.
export async function select(home: string, root: string, name: string, deadline: number,
  create?: { offline: boolean; exclusive?: boolean },
) {
  const key = sessionKey(root, name)
  const parent = join(home, 'sessions')
  await directory(parent)
  const matches = (await readdir(parent)).filter(id => idPattern.test(id) && id.startsWith(key))
  if (matches.length > 1) throw new Failure(3, 'Conflicting sessions. Inspect playtest list and use --id.')
  const existing = matches.length ? await inspect(home, matches[0], true) : undefined
  if (existing) {
    if (create?.exclusive) throw new Failure(3, 'Session already exists. Choose a different --session name.')
    if (create && existing.offline !== create.offline) {
      throw new Failure(3, 'Session mode differs. Use a new --session or start with the original mode.')
    }
    return existing
  }
  if (!create) throw new Failure(3, 'No session "' + name + '" for ' + root + '. Run playtest start or list.')
  const { offline } = create
  return locked(home, 'ports', deadline, async () => {
    const checkout = await identity(root)
    const id = key + '-' + randomBytes(12).toString('hex')
    const taken = new Set((await sessions(home)).map(s => s.port))
    let port = await freePort()
    while (taken.has(port)) port = await freePort()
    const dir = join(home, 'sessions', id)
    await mkdir(dir, { mode: 0o700 })
    const data = { format: 'playtest/v2', id, checkout, root, name, offline, port }
    await initializeRuntime(dir)
    await writeJson(join(dir, 'owner.json'), data)
    return { id, root, name, offline, port, dir, server: join(dir, 'server') }
  })
}

export async function byId(home: string, id: string, requireCheckout = false) {
  if (!idPattern.test(id)) throw new Failure(2, 'Use a full session ID from playtest list')
  await directory(join(home, 'sessions'))
  const s = await inspect(home, id, requireCheckout)
  if (!s) throw new Failure(3, 'No such session: ' + id)
  return s
}

export async function removeSession(home: string, session: Session) {
  const current = await inspect(home, session.id)
  if (!current || current.dir !== session.dir) throw new Failure(3, 'Session ownership changed')
  await rm(current.dir, { recursive: true })
}
