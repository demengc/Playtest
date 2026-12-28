import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { directory, Failure, locked, remaining, type Detail, type Machine, type PlayerRequest, type Session } from './core.ts'

export interface Job {
  client: NonNullable<Machine['client']>
  session: Session
  request: PlayerRequest
  deadline: number
  artifacts: string
}

async function validate({ action, args, params }: PlayerRequest) {
  if (action === 'chat' && (!args[0]?.trim() || /[\r\n\0]/.test(args[0]))) {
    throw new Failure(2, 'Provide one non-empty line of chat or a slash command')
  }
  if (action === 'click' && (!/^\d+$/.test(args[0]) || !Number.isSafeInteger(Number(args[0])))) {
    throw new Failure(2, 'Provide a non-negative integer menu slot')
  }
  if (action === 'test') {
    if (!args.length || params.some(value => value.indexOf('=') <= 0)) {
      throw new Failure(2, 'Provide test files and use --param KEY=VALUE')
    }
    for (const file of args) {
      if (!(await stat(file).catch(() => undefined))?.isFile()) throw new Failure(2, 'Invalid test file: ' + file)
    }
  }
}

// A scenario can set its own timeout or sleep between bridge calls. Stop the VM
// before releasing the client lock, even when the caller's deadline expires.
async function run(job: Job): Promise<Detail> {
  remaining(job.deadline)
  const worker = new Worker(new URL('./bridge.ts', import.meta.url), {
    workerData: job, env: {}, execArgv: [], stdout: true,
  })
  worker.stdout.resume()
  let timer: NodeJS.Timeout | undefined
  try {
    return await new Promise<Detail>((resolve, reject) => {
      timer = setTimeout(() => reject(new Failure(4, 'Player operation timed out', { dispatched: 'unknown' })), remaining(job.deadline))
      worker.once('error', error => reject(new Failure(1, String(error))))
      worker.once('exit', () => reject(new Failure(1, 'Client worker exited without a result')))
      worker.once('message', ({ result, error }) => {
        if (error) reject(new Failure(error.code, error.message, error.details))
        else resolve(result)
      })
    })
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}

export async function player(m: Machine, s: Session, request: PlayerRequest, deadline: number): Promise<Detail> {
  await validate(request)
  const client = m.client
  if (!client || !isAbsolute(client.discovery) || !isAbsolute(client.config) ||
      !/^[1-9]\d*\.json$/.test(basename(client.discovery)) || !/^[a-zA-Z0-9_]{1,16}$/.test(client.player)) {
    throw new Failure(2, 'Set client.player, client.config and client.discovery (absolute path to bridges/<pid>.json)')
  }
  return locked(m.home, 'client:' + basename(client.discovery), deadline, async () => {
    const artifacts = join(s.dir, 'artifacts')
    if (request.action === 'test' || request.action === 'screenshot') await directory(artifacts)
    const path = join(artifacts, randomUUID())
    try {
      return await run({ client, session: s, request, deadline, artifacts: path })
    } catch (error) {
      if (error instanceof Failure && request.action === 'test' && (await stat(path).catch(() => undefined))?.isDirectory()) {
        error.details.artifacts = path
      }
      throw error
    }
  })
}
