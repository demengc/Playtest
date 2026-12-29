import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isMap, parseDocument } from 'yaml'
import { Failure, type Project } from './core.ts'

const flat = {
  biome: 'minecraft:plains',
  layers: [
    { block: 'minecraft:bedrock', height: 1 },
    { block: 'minecraft:dirt', height: 2 },
    { block: 'minecraft:grass_block', height: 1 },
  ],
}

const globalConfig = 'config/paper-global.yml'
const disabled = [
  ['misc', 'enable-nether'],
  ['misc', 'enable-end'],
  ['spark', 'enabled'],
  ['update-checker', 'enabled'],
]

const supportedPaper = { version: '26.4.1', build: 94 }

export function requireSupportedPaper(paper: Project['paper']) {
  const { version, build } = supportedPaper
  if (paper.version !== version || paper.build !== build) {
    throw new Failure(2, `Unsupported Paper ${paper.version} build ${paper.build}. Pin ${version} build ${build} and its SHA-256 in playtest.json and start a new session.`)
  }
}

async function readGlobal(server: string) {
  const path = join(server, globalConfig)
  try {
    if (!(await lstat(join(server, 'config'))).isDirectory() || !(await lstat(path)).isFile()) {
      throw new Failure(3, 'Expected a regular Paper configuration at ' + path)
    }
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return ''
  }
}

function mergeGlobal(text: string) {
  const doc = parseDocument(text, { intAsBigInt: true })
  if (doc.errors.length || (doc.contents && !isMap(doc.contents)) ||
      disabled.some(([section]) => doc.has(section) && !isMap(doc.get(section)))) {
    throw new Failure(3, 'Invalid Paper configuration in ' + globalConfig)
  }
  if (doc.has('_version') && doc.get('_version') !== 32n) {
    throw new Failure(3, 'Expected Paper config version 32 in ' + globalConfig)
  }
  if (doc.has('_version') && disabled.every(path => doc.getIn(path) === false)) return text
  doc.set('_version', 32)
  for (const path of disabled) doc.setIn(path, false)
  return doc.toString({ lineWidth: 0 })
}

export async function settings(port: number, offline: boolean, existingServer?: string): Promise<Record<string, string>> {
  return {
    'server.properties': `server-ip=127.0.0.1
server-port=${port}
enable-rcon=false
enable-query=false
white-list=false
online-mode=${!offline}
enforce-secure-profile=${!offline}
pause-when-empty-seconds=-1
level-type=minecraft:flat
level-seed=243
generator-settings=${JSON.stringify(flat)}
generate-structures=false
view-distance=4
simulation-distance=4
management-server-enabled=false
network-compression-threshold=-1
`,
    [globalConfig]: mergeGlobal(existingServer ? await readGlobal(existingServer) : ''),
  }
}
