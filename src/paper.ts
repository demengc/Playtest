import { execFile, spawn, type ExecFileException } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import { digest, directory, Failure, locked, remaining, type Machine, type Project, type Session } from './core.ts'
import { download } from './download.ts'
import { requireSupportedPaper, settings } from './paper-settings.ts'

const run = promisify(execFile)
export const runtime = ['cache', 'libraries', 'versions']

async function hasDirectory(path: string) {
  const entry = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!entry) return false
  if (!entry.isDirectory()) throw new Failure(3, 'Expected a real directory at ' + path)
  return true
}

async function prepare(java: string, jar: string, target: string, deadline: number) {
  if (await hasDirectory(target)) return
  const work = await mkdtemp(target + '.')
  try {
    await run(java, ['-Dpaperclip.patchonly=true', '-jar', jar], {
      cwd: work, timeout: remaining(deadline), killSignal: 'SIGKILL',
    }).catch((error: ExecFileException) => {
      if (error.killed && error.signal === 'SIGKILL') throw new Failure(4, 'Paperclip preparation timed out')
      if (error.code === 'ENOENT' || error.code === 'EACCES') throw new Failure(2, 'Cannot run Java: ' + java)
      const output = [error.stdout, error.stderr].join('\n').trim() || error.message
      throw new Failure(1, 'Paperclip preparation failed', { output: output.slice(-4000) })
    })
    // Publish the complete runtime in one rename, excluding any unrelated outputs.
    const ready = join(work, 'runtime')
    await mkdir(ready)
    for (const name of runtime) {
      const source = join(work, name)
      if (!await hasDirectory(source)) throw new Failure(1, 'Paperclip did not prepare ' + name)
      await rename(source, join(ready, name))
    }
    remaining(deadline)
    await rename(ready, target)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

export async function configure(dir: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name)
    await directory(dirname(path))
    await writeFile(path, text, { flag: 'wx' })
  }
}

// Keep overworld terrain and generation data, without player, plugin or session files.
const overworld = 'dimensions/minecraft/overworld'
const worldFiles = [
  'level.dat', 'data/minecraft',
  overworld + '/region', overworld + '/data/minecraft',
  overworld + '/data/paper/level_overrides.dat', overworld + '/data/paper/metadata.dat',
]

export async function copy(source: string, target: string, deadline: number, world = false) {
  await cp(source, target, {
    recursive: true, mode: constants.COPYFILE_FICLONE,
    async filter(path) {
      remaining(deadline)
      const entry = await lstat(path)
      if (!entry.isFile() && !entry.isDirectory()) throw new Failure(3, 'Unexpected Paper cache entry: ' + path)
      if (!world || path === source) return true
      const name = relative(source, path)
      return worldFiles.some(file => file === name || file.startsWith(name + '/') || name.startsWith(file + '/'))
    },
  })
}

async function template(java: string, jar: string, prepared: string, deadline: number) {
  const files = await settings(0, false)
  files['server.properties'] = files['server.properties'].replace('white-list=false', 'white-list=true')
  const config = JSON.stringify(files)
  const target = join(prepared, 'world-v2-' + digest(config))
  if (await hasDirectory(target)) return target
  remaining(deadline)
  const script = fileURLToPath(new URL('./paper-init.ts', import.meta.url))
  const helper = spawn(process.execPath, [script, java, jar, String(deadline), target, config], {
    cwd: prepared, detached: true,
  })
  let message = ''
  let output = ''
  helper.stdout.setEncoding('utf8').on('data', chunk => { message += chunk })
  helper.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
  const cancel = () => helper.stdin.destroy()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const [code, signal] = await once(helper, 'close')
    if (code !== 0) {
      throw new Failure(code === 2 || code === 3 || code === 4 ? code : 1,
        'Paper initialization failed: ' + (message.trim() || signal || code), { output: output.trim() })
    }
    return target
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

export async function copyWorld(source: string, path: string, deadline: number) {
  await copy(source, path, deadline, true)
  // Gunzip verifies each checksum, including on a warm cache hit before reset.
  async function readNbt(name: string) {
    try {
      const file = join(path, name)
      const nbt = gunzipSync(await readFile(file), { maxOutputLength: 1024 * 1024 })
      if (nbt.length >= 4 && nbt[0] === 10 && nbt.at(-1) === 0) return nbt
    } catch {
      // Missing and truncated saves both require rebuilding the template.
    }
    throw new Failure(1, 'Missing or invalid Paper world file: ' + name)
  }
  await readNbt('level.dat')
  const region = join(path, overworld, 'region')
  if (!await hasDirectory(region) || !(await readdir(region, { withFileTypes: true })).some(e => e.isFile() && e.name.endsWith('.mca'))) {
    throw new Failure(1, 'Missing Paper spawn terrain')
  }
  // Paper requires all three files to recognize a modern world without migration.
  await readNbt(overworld + '/data/minecraft/world_gen_settings.dat')
  await readNbt(overworld + '/data/paper/level_overrides.dat')
  const metadata = overworld + '/data/paper/metadata.dat'
  const nbt = await readNbt(metadata)
  // NBT root contains an int DataVersion and a data compound with a four-int UUID.
  const version = '\x03\0\x0bDataVersion'
  const uuid = '\x0a\0\x04data\x0b\0\x04uuid\0\0\0\x04'
  const text = nbt.toString('latin1')
  const versionFirst = text.startsWith(version, 3)
  const dataStart = versionFirst ? 3 + version.length + 4 : 3
  const start = dataStart + uuid.length
  if (text.length !== 3 + version.length + 4 + uuid.length + 16 + 2 ||
      !text.startsWith('\x0a\0\0') || !text.startsWith(uuid, dataStart) || text[start + 16] !== '\0' ||
      (!versionFirst && !text.startsWith(version, start + 17)) || !text.endsWith('\0')) {
    throw new Failure(1, 'Unsupported Paper world UUID format: ' + metadata)
  }
  Buffer.from(randomUUID().replaceAll('-', ''), 'hex').copy(nbt, start)
  await writeFile(join(path, metadata), gzipSync(nbt))
}

export async function provision(m: Machine, s: Session, paper: Project['paper'], deadline: number,
  options: { fresh?: boolean; beforeInstall?: () => Promise<void> } = {},
): Promise<void> {
  remaining(deadline)
  requireSupportedPaper(paper)
  const { sha256, version, build } = paper
  const url = `https://fill-data.papermc.io/v1/objects/${sha256}/paper-${version}-${build}.jar`
  const root = join(m.cache, 'paper')
  const world = options.fresh || !await hasDirectory(join(s.server, 'world'))
  const missing = []
  for (const name of runtime) {
    if (options.fresh || !await hasDirectory(join(s.server, name))) missing.push(name)
  }
  const stage = await mkdtemp(join(s.dir, '.paper-'))
  try {
    const jar = join(stage, 'paper.jar')
    // Lock in the cache itself so different Playtest homes can share a single preparation.
    const prepared = join(root, sha256)
    const sourceWorld = await locked(m.cache, 'paper:' + sha256, deadline, async () => {
      const source = await download(m, url, sha256, deadline)
      await copyFile(source, jar, constants.COPYFILE_FICLONE)
      if (missing.length || world) {
        await directory(root)
        await prepare(m.java, jar, prepared, deadline)
        if (world) return template(m.java, jar, prepared, deadline)
      }
    })
    for (const name of missing) await copy(join(prepared, name), join(stage, name), deadline)
    if (sourceWorld) {
      await copyWorld(sourceWorld, join(stage, 'world'), deadline)
      missing.push('world')
    }
    const config = () => settings(s.port, s.offline, options.fresh ? undefined : s.server)
    const files = await config()
    files['eula.txt'] = 'eula=true\n'
    await configure(stage, files)
    remaining(deadline)
    await options.beforeInstall?.()
    remaining(deadline)
    if (options.fresh || !await hasDirectory(s.server)) {
      if (options.fresh) await rm(s.server, { recursive: true, force: true })
      await rename(stage, s.server)
      return
    }
    // Reconcile edits made during shutdown after validating the pre-stop settings.
    if (options.beforeInstall) {
      for (const [name, text] of Object.entries(await config())) {
        if (files[name] !== text) await writeFile(join(stage, name), text)
      }
    }
    remaining(deadline)
    for (const name of [...missing, 'paper.jar', ...Object.keys(files)]) {
      const target = join(s.server, name)
      await directory(dirname(target))
      await rename(join(stage, name), target)
    }
    remaining(deadline)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
