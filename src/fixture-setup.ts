import { randomUUID } from 'node:crypto'
import { access, copyFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { player } from './client.ts'
import { freePort } from './sessions.ts'
import { directory, Failure, readJson, writeJson, type Machine, type Session } from './core.ts'
import { download } from './download.ts'
import loader from './fabric-loader.json' with { type: 'json' }

const mods = {
  'https://cdn.modrinth.com/data/P7dR8mSH/versions/PBs6hru1/fabric-api-0.170.1%2B26.4.1.jar':
    'f12968c58ba86ada3840f3cab59db7e695974498b7aa85f7b8c759201a1f977b',
  'https://github.com/denfry/mcpfabric/releases/download/v1.2.0/mcpfabric-1.2.0%2B26.4.1.jar':
    '18ddc37c3c8a1d0db9c80cec11249c1a9ea371b1fad5269a55f28df2b8666e27',
}

interface Vanilla {
  libraries: { downloads: { artifact: { path: string } }; rules?: { os?: { name?: string } }[] }[]
  assetIndex: { id: string }
}

async function prepare(m: Machine, s: Session, game: string, name: string, deadline: number) {
  const base = process.env.PLAYTEST_MINECRAFT || join(homedir(), 'Library/Application Support/minecraft')
  const version = '26.4.1'
  const vanilla = join(base, 'versions', version, version)
  const manifest = await readJson(vanilla + '.json').catch(() => {
    throw new Failure(2, 'Launch vanilla ' + version + ' in Minecraft Launcher once. Expected ' + vanilla + '.json')
  }) as Vanilla
  const libs = manifest.libraries
    .filter(lib => !lib.rules || lib.rules.some(rule => rule.os?.name === 'osx'))
    .map(lib => join(base, 'libraries', lib.downloads.artifact.path))
  libs.push(vanilla + '.jar')
  await Promise.all(libs.map(path => access(path)))
  await directory(join(game, 'mods'))
  await directory(join(game, 'config'))
  await writeJson(join(game, 'config/mcpfabric.config.json'), { port: await freePort(), requireAuth: true, host: '127.0.0.1' })
  await writeFile(join(game, 'options.txt'), [
    'skipMultiplayerWarning:true', 'onboardAccessibility:false', 'pauseOnLostFocus:false',
    'renderDistance:4', 'simulationDistance:5', 'maxFps:60', 'soundCategory_master:0.0',
    'tutorialStep:none', 'guiScale:2', '',
  ].join('\n'))
  for (const [url, sha] of Object.entries(mods)) {
    await copyFile(await download(m, url, sha, deadline), join(game, 'mods', sha + '.jar'))
  }
  const fabric = await Promise.all(Object.entries(loader).map(([url, sha]) => download(m, url, sha, deadline)))
  return [
    '-XstartOnFirstThread', '-Xmx2G', '-XX:+UnlockDiagnosticVMOptions', '-XX:-UseBASE64Intrinsics',
    '--enable-native-access=ALL-UNNAMED', '--add-exports', 'java.base/jdk.internal.misc=ALL-UNNAMED',
    '-Duser.home=' + game, '-cp', [...fabric, ...libs].join(':'), 'net.fabricmc.loader.impl.launch.knot.KnotClient',
    '--username', name, '--version', version, '--gameDir', game, '--assetsDir', join(base, 'assets'),
    '--assetIndex', manifest.assetIndex.id, '--uuid', randomUUID().replaceAll('-', ''), '--accessToken', '0',
    '--width', '960', '--height', '640', '--quickPlayMultiplayer', '127.0.0.1:' + s.port,
  ]
}

export interface Setup {
  m: Machine
  s: Session
  game: string
  name: string
  deadline: number
  identity?: Machine['client']
}

async function setup({ m, s, game, name, deadline, identity }: Setup) {
  if (!identity) return prepare(m, s, game, name, deadline)
  for (;;) {
    const info = await readJson(identity.discovery).catch(() => undefined) as { player?: string } | undefined
    if (info?.player === name) {
      const state = await player({ ...m, client: identity }, s, { action: 'status', args: [], params: [] }, deadline)
      if (state.inWorld && state.screen === 'none') return []
      if (state.screen === 'disconnected') throw new Failure(1, 'Client disconnected. Inspect server and client logs.')
    }
    await sleep(200)
  }
}

try {
  parentPort!.postMessage({ result: await setup(workerData) })
} catch (error) {
  const { code, message, details } = error instanceof Failure ? error : new Failure(1, String(error))
  parentPort!.postMessage({ error: { code, message, details } })
}
