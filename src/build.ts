import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Failure, locked, remaining } from './core.ts'

const [owner, home, until, file, ...args] = process.argv.slice(2)
const deadline = Number(until)

async function run() {
  // A CLI killed while queued must not start a delayed build after another deployment.
  if (process.ppid !== Number(owner)) return
  const timeout = remaining(deadline)
  // Stop the wrapper's children too, before releasing the project's build lock.
  function kill() {
    if (!child.pid) return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
    }
  }
  process.once('SIGINT', kill)
  process.once('SIGTERM', kill)
  const child = spawn(file, args, { stdio: ['ignore', 2, 2], detached: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, timeout)
  try {
    const [code, signal] = await once(child, 'exit')
    if (timedOut || Date.now() >= deadline) throw new Failure(4, 'Build timed out: ' + file)
    if (code !== 0) throw new Failure(1, `Build failed (${signal ?? code}): ${file}`)
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(1, 'Cannot run build: ' + String(error))
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', kill)
    process.off('SIGTERM', kill)
  }
}

try {
  // The CLI holds the staging lock. This helper holds a second lock for the build's full lifetime.
  await locked(home, 'builder:' + process.cwd(), deadline, run)
} catch (error) {
  process.exitCode = error instanceof Failure ? error.code : 1
  if (process.ppid === Number(owner)) console.log(error instanceof Error ? error.message : String(error))
}
