import { execFile, type ExecFileException } from 'node:child_process'
import { constants, copyFile, cp, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { directory, Failure, locked, remaining, type Machine, type Project, type Session } from './core.ts'
import { download } from './download.ts'

const run = promisify(execFile)
const runtime = ['cache', 'libraries', 'versions']
const flat = {
  biome: 'minecraft:plains',
  layers: [
    { block: 'minecraft:bedrock', height: 1 },
    { block: 'minecraft:dirt', height: 2 },
    { block: 'minecraft:grass_block', height: 1 },
  ],
}

function properties(s: Session) {
  return `server-ip=127.0.0.1
server-port=${s.port}
enable-rcon=false
enable-query=false
white-list=false
online-mode=${!s.offline}
enforce-secure-profile=${!s.offline}
pause-when-empty-seconds=-1
level-type=minecraft:flat
level-seed=243
generator-settings=${JSON.stringify(flat)}
generate-structures=false
view-distance=4
simulation-distance=4
`
}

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

export async function provision(m: Machine, s: Session, paper: Project['paper'], deadline: number,
  options: { fresh?: boolean; beforeInstall?: () => Promise<void> } = {},
): Promise<void> {
  remaining(deadline)
  const { sha256, version, build } = paper
  const url = `https://fill-data.papermc.io/v1/objects/${sha256}/paper-${version}-${build}.jar`
  const root = join(m.cache, 'paper')
  const missing = []
  for (const name of runtime) {
    if (options.fresh || !await hasDirectory(join(s.server, name))) missing.push(name)
  }
  const stage = await mkdtemp(join(s.dir, '.paper-'))
  try {
    const jar = join(stage, 'paper.jar')
    // Lock in the cache itself so different Playtest homes can share a single preparation.
    const prepared = await locked(m.cache, 'paper:' + sha256, deadline, async () => {
      const source = await download(m, url, sha256, deadline)
      await copyFile(source, jar, constants.COPYFILE_FICLONE)
      const target = join(root, sha256)
      if (missing.length) {
        await directory(root)
        await prepare(m.java, jar, target, deadline)
      }
      return target
    })
    for (const name of missing) {
      await cp(join(prepared, name), join(stage, name), {
        recursive: true, mode: constants.COPYFILE_FICLONE,
        async filter(path) {
          remaining(deadline)
          const entry = await lstat(path)
          if (!entry.isFile() && !entry.isDirectory()) throw new Failure(3, 'Unexpected Paper cache entry: ' + path)
          return true
        },
      })
    }
    await writeFile(join(stage, 'server.properties'), properties(s))
    await writeFile(join(stage, 'eula.txt'), 'eula=true\n')
    remaining(deadline)
    await options.beforeInstall?.()
    if (options.fresh) await rm(s.server, { recursive: true, force: true })
    await directory(s.server)
    for (const name of [...missing, 'paper.jar', 'server.properties', 'eula.txt']) {
      await rename(join(stage, name), join(s.server, name))
    }
    remaining(deadline)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
