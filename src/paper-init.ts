import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { Failure, remaining } from './core.ts'
import { configure, copy, copyWorld, runtime } from './paper.ts'
import { paperArgs, paperDone, paperInfo, startupFailures } from './supervisor.ts'

const [java, jar, until, target, files] = process.argv.slice(2)
const deadline = Number(until)
const abort = new AbortController()
const { signal } = abort
// A killed CLI closes the pipe. Paper itself ignores EOF on stdin.
process.stdin.once('end', () => abort.abort(new Failure(1, 'Paper initialization interrupted'))).resume()
const timer = setTimeout(() => abort.abort(new Failure(4, 'Paper initialization timed out')), deadline - Date.now())
let output = ''

async function initialize(cwd: string) {
  signal.throwIfAborted()
  remaining(deadline)
  const child = spawn(java, paperArgs(jar), { cwd, detached: true })
  function kill() {
    if (!child.pid) return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
    }
  }
  signal.addEventListener('abort', kill)
  let stopping = false
  let saving = false
  child.stdin.on('error', error => abort.abort(new Failure(1, error.message)))
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', raw => {
      const line = stripVTControlCharacters(raw)
      output = (output + line + '\n').slice(-4000)
      if (startupFailures.some(pattern => pattern.test(line)) || /Failed to save|Couldn't save|Could not save/i.test(line)) {
        abort.abort(new Failure(1, line))
        return
      }
      const message = paperInfo.exec(line)?.[1] ?? ''
      if (stopping && message === 'Saving worlds') saving = true
      if (!stopping && paperDone.test(message)) {
        stopping = true
        child.stdin.write('stop\n')
      }
    })
  }
  try {
    const [code, reason] = await once(child, 'close').catch(() => {
      throw new Failure(2, 'Cannot run Java: ' + java)
    })
    signal.throwIfAborted()
    if (code !== 0 || !saving) throw new Failure(1, 'Paper did not shut down cleanly (' + (reason ?? code) + ')')
  } finally {
    signal.removeEventListener('abort', kill)
  }
}

async function prepare() {
  const work = await mkdtemp(join(process.cwd(), '.init-'))
  try {
    for (const name of runtime) await copy(join(process.cwd(), name), join(work, name), deadline)
    await configure(work, { ...JSON.parse(files), 'eula.txt': 'eula=true\n' })
    await initialize(work)
    const ready = join(work, 'ready')
    await copyWorld(join(work, 'world'), ready, deadline)
    signal.throwIfAborted()
    remaining(deadline)
    await rename(ready, target)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

try {
  await prepare()
} catch (error) {
  process.exitCode = error instanceof Failure ? error.code : 1
  if (!process.stdin.readableEnded) {
    console.log(error instanceof Error ? error.message : String(error))
    if (output) console.error(output)
  }
} finally {
  clearTimeout(timer)
  process.stdin.destroy()
}
