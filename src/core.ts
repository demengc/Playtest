import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

export type Detail = Record<string, unknown>
export class Failure extends Error {
  code: 1 | 2 | 3 | 4
  details: Detail

  constructor(code: Failure['code'], message: string, details: Detail = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}

export function remaining(deadline: number): number {
  const ms = deadline - Date.now()
  if (ms <= 0) throw new Failure(4, 'Operation timed out')
  return ms
}

export function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export async function directory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw new Failure(3, 'Expected a real directory at ' + path)
}

export async function readJson(path: string): Promise<unknown> {
  const data = await readFile(path, 'utf8')
  try {
    return JSON.parse(data)
  } catch {
    throw new Failure(2, 'Invalid JSON in ' + path)
  }
}

export async function writeJson(path: string, value: unknown) {
  const temp = path + '.' + randomUUID()
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  await rename(temp, path)
}

// SQLite releases the file lock even when the CLI is killed. Never unlink a lock file.
export async function locked<T>(home: string, key: string, deadline: number, action: () => Promise<T>, busy?: string): Promise<T> {
  const dir = join(home, 'locks')
  await directory(dir)
  const db = new DatabaseSync(join(dir, digest(key) + '.db'))
  try {
    for (;;) {
      try {
        db.exec('BEGIN EXCLUSIVE')
        break
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error
        if (busy) throw new Failure(3, busy)
        if (Date.now() >= deadline) throw new Failure(4, 'Timed out waiting for lock: ' + key)
        await sleep(50)
      }
    }
    remaining(deadline)
    return await action()
  } finally {
    db.close()
  }
}

export interface Machine {
  home: string
  cache: string
  java: string
  eula: boolean
  client?: { discovery: string; player: string; config: string }
}

export interface Project {
  paper: { version: string; build: number; sha256: string }
  plugin: { name: string; artifact: string; build: string[] }
  dependencies: { name: string; url: string; sha256: string }[]
  ready: string[]
}

export interface Session {
  id: string
  root: string
  name: string
  dir: string
  server: string
  port: number
  offline: boolean
}

export interface Plugin {
  name: string
  version: string
  sha256: string
}

export interface Release {
  paper: Project['paper']
  ready: string[]
  plugins: Plugin[]
}

export interface Status {
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'unknown'
  cursor: number
  pid?: number
  reason?: string
}

export type PlayerAction = 'status' | 'join' | 'leave' | 'chat' | 'menu' | 'click' | 'close' | 'screenshot' | 'test'
export interface PlayerRequest {
  action: PlayerAction
  args: string[]
  params: string[]
}
