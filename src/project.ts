import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { glob, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { isScalar, parseDocument } from 'yaml'
import { z } from 'zod'
import { digest, directory, Failure, readJson, remaining, type Machine, type Plugin, type Project, type Session } from './core.ts'
import { download } from './download.ts'
import { requireSupportedPaper } from './paper-settings.ts'

const name = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const line = z.string().regex(/^[^\r\n\0]+$/).refine(value => value.trim().length > 0)
const configSchema = z.strictObject({
  paper: z.strictObject({
    version: z.string().regex(/^\d+(?:\.\d+)+(?:-[a-zA-Z0-9.-]+)?$/),
    build: z.int().positive(),
    sha256,
  }),
  plugin: z.strictObject({
    name,
    build: z.array(z.string().regex(/^[^\0]*$/)).min(1).refine(args => !!args[0]?.trim(), 'Expected a build executable'),
    artifact: line.refine(path => !isAbsolute(path) && !path.split('/').includes('..') && /\.jar$/i.test(path),
      'Expected a relative JAR path or glob within the project'),
  }),
  dependencies: z.array(z.strictObject({
    name, sha256,
    url: z.url({ protocol: /^https$/ }).startsWith('https://').refine(value => {
      const url = URL.parse(value)
      return url && !url.username && !url.password
    }, 'Use a public HTTPS URL without credentials'),
  })).default([]),
  ready: z.array(line).default([]),
})

export const releaseSchema = configSchema.pick({ paper: true, ready: true }).extend({
  plugins: z.array(z.strictObject({ name, version: line, sha256 })).min(1),
})

export async function project(root: string): Promise<Project> {
  const path = join(root, 'playtest.json')
  const data = await readJson(path).catch(error => {
    if (error.code === 'ENOENT') throw new Failure(2, 'Missing ' + path)
    throw error
  })
  const result = configSchema.safeParse(data)
  if (!result.success) throw new Failure(2, path + '\n' + z.prettifyError(result.error))
  requireSupportedPaper(result.data.paper)
  const { plugin, dependencies } = result.data
  const names = [plugin, ...dependencies].map(p => p.name.toLowerCase())
  if (new Set(names).size !== names.length) throw new Failure(2, 'Duplicate plugin name in ' + path)
  return result.data
}

async function build(home: string, root: string, argv: string[], deadline: number) {
  remaining(deadline)
  const script = fileURLToPath(new URL('./build.ts', import.meta.url))
  const helper = spawn(process.execPath, [script, String(process.pid), home, String(deadline), ...argv], {
    cwd: root, stdio: ['ignore', 'pipe', 'inherit'], detached: true,
  })
  let message = ''
  helper.stdout.setEncoding('utf8').on('data', chunk => { message += chunk })
  const cancel = () => helper.kill('SIGTERM')
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const [code, signal] = await once(helper, 'close')
    if (code !== 0) {
      throw new Failure(code === 4 || code === 3 ? code : 1, message.trim() || `Build helper failed (${signal ?? code})`)
    }
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

async function artifact(root: string, pattern: string, deadline: number) {
  let match: string | undefined
  for await (const item of glob(pattern, { cwd: root })) {
    remaining(deadline)
    if (match) throw new Failure(1, `Multiple JARs match ${pattern}: ${match}, ${item}`)
    match = item
  }
  if (!match) throw new Failure(1, 'No JAR matches ' + pattern)
  const path = join(root, match)
  const resolved = relative(await realpath(root), await realpath(path))
  if (resolved.split('/')[0] === '..' || !(await lstat(path)).isFile()) {
    throw new Failure(3, 'Expected a regular JAR inside the project: ' + match)
  }
  return path
}

const paperDependencies = z.record(name, z.object({ required: z.boolean().default(true) }))
const descriptor = z.object({
  name,
  version: line.refine(value => !value.includes('${'), 'Unresolved plugin version'),
  depend: z.array(name).default([]),
  provides: z.array(name).default([]),
  dependencies: z.object({ bootstrap: paperDependencies.optional(), server: paperDependencies.optional() }).optional(),
})

function inspect(bytes: Buffer, expected: string) {
  try {
    const seen = new Set<string>()
    const entries = unzipSync(bytes, {
      filter(entry) {
        if (entry.name !== 'paper-plugin.yml' && entry.name !== 'plugin.yml') return false
        if (seen.has(entry.name) || entry.originalSize > 1024 * 1024) throw new Error('Duplicate or oversized ' + entry.name)
        seen.add(entry.name)
        return true
      },
    })
    const yaml = entries['paper-plugin.yml'] ?? entries['plugin.yml']
    if (!yaml) throw new Error('Missing plugin.yml or paper-plugin.yml')
    const doc = parseDocument(new TextDecoder('utf-8', { fatal: true }).decode(yaml))
    if (doc.errors.length) throw doc.errors[0]
    // YAML numbers lose trailing zeros in unquoted versions such as 1.10.
    const version = doc.get('version', true)
    if (isScalar(version) && typeof version.value === 'number') doc.set('version', version.source)
    const result = descriptor.safeParse(doc.toJS())
    if (!result.success) throw new Error(z.prettifyError(result.error))
    const plugin = result.data
    if (plugin.name !== expected) throw new Error('Found plugin ' + plugin.name)
    const required = new Set(plugin.depend)
    for (const group of Object.values(plugin.dependencies ?? {})) {
      for (const [key, options] of Object.entries(group ?? {})) {
        if (options.required) required.add(key)
      }
    }
    return { version: plugin.version, required, provides: plugin.provides }
  } catch (error) {
    throw new Failure(1, `Invalid JAR for ${expected}: ${String(error)}`)
  }
}

export async function stage(m: Machine, s: Session, config: Project, deadline: number): Promise<Plugin[]> {
  await build(m.home, s.root, config.plugin.build, deadline)
  const file = await artifact(s.root, config.plugin.artifact, deadline)
  const staged = join(s.dir, 'staged')
  await rm(staged, { recursive: true, force: true })
  await mkdir(staged, { mode: 0o700 })
  const plugins: Plugin[] = []
  const available = new Set<string>()
  const requires = new Map<string, Set<string>>()
  try {
    for (const item of [config.plugin, ...config.dependencies]) {
      remaining(deadline)
      const path = 'url' in item ? await download(m, item.url, item.sha256, deadline) : file
      const bytes = await readFile(path)
      const sha256 = digest(bytes)
      if ('sha256' in item && sha256 !== item.sha256) throw new Failure(1, 'SHA-256 mismatch for ' + item.name)
      const { version, required, provides } = inspect(bytes, item.name)
      available.add(item.name)
      for (const alias of provides) available.add(alias)
      requires.set(item.name, required)
      plugins.push({ name: item.name, version, sha256 })
      await writeFile(join(staged, item.name + '.jar'), bytes, { mode: 0o600, flag: 'wx' })
    }
    for (const [plugin, required] of requires) {
      for (const dependency of required) {
        if (!available.has(dependency)) throw new Failure(2, `${plugin} requires ${dependency}. Add it to playtest.json dependencies.`)
      }
    }
    remaining(deadline)
    return plugins
  } catch (error) {
    await rm(staged, { recursive: true, force: true })
    throw error
  }
}

export async function verifyInstalled(s: Session, plugins: Plugin[]) {
  const dir = join(s.server, 'plugins')
  const bad = new Failure(3, 'Deployed JARs differ from the recorded release. Run deploy to restore them.')
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) throw bad
  const expected = new Map(plugins.map(p => [p.name + '.jar', p.sha256]))
  for (const file of await readdir(dir, { withFileTypes: true })) {
    if (!/\.jar$/i.test(file.name)) continue
    if (!file.isFile() || !expected.has(file.name) || digest(await readFile(join(dir, file.name))) !== expected.get(file.name)) throw bad
    expected.delete(file.name)
  }
  if (expected.size) throw bad
}

export async function install(s: Session): Promise<void> {
  const staged = join(s.dir, 'staged')
  const plugins = join(s.server, 'plugins')
  if (!(await lstat(staged)).isDirectory()) throw new Failure(3, 'Invalid staging directory')
  const next = await readdir(staged, { withFileTypes: true })
  if (!next.length || next.some(file => !file.isFile() || !file.name.endsWith('.jar'))) {
    throw new Failure(3, 'Expected staged plugin JARs')
  }
  await directory(s.server)
  await directory(plugins)
  const old = (await readdir(plugins, { withFileTypes: true })).filter(file => /\.jar$/i.test(file.name))
  for (const file of old) {
    if (!file.isFile()) throw new Failure(3, 'Expected a regular plugin JAR: ' + file.name)
  }

  // Move only top-level JARs. Keep the previous set until all replacements are in place.
  const backup = await mkdtemp(join(s.dir, 'previous-'))
  const moved: [string, string][] = []
  async function move(from: string, to: string) {
    await rename(from, to)
    moved.push([from, to])
  }
  try {
    for (const { name } of old) await move(join(plugins, name), join(backup, name))
    for (const { name } of next) await move(join(staged, name), join(plugins, name))
  } catch (error) {
    for (const [from, to] of moved.reverse()) await rename(to, from)
    await rm(backup, { recursive: true })
    throw new Failure(1, 'Cannot install plugins: ' + String(error))
  }
  await rm(backup, { recursive: true })
  await rm(staged, { recursive: true })
}
