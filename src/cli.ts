#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { execute, type Command } from './commands.ts'
import { Failure, type Release } from './core.ts'
import { machine } from './sessions.ts'

const help = `Usage: playtest <command> [--project DIR] [--session NAME] [--timeout SEC] [--json]

Server
  start [--offline] [--new]         Build and start. --new refuses an existing name
  status                            Show the selected session and deployment
  list                              Show sessions across all projects
  deploy                            Rebuild and restart, keeping data
  restart                           Restart the installed build
  console "LINE" [--expect TEXT]    Send a line and optionally match new output
  logs [--lines N] [--since BYTE]   Read the last N lines (default 80)
  stop                              Shut down and retain session data

Client
  client PLAYER -- PROGRAM ...      Run with a visible offline client on macOS
  player status | join | leave | menu | close | screenshot
  player chat "MESSAGE" | click SLOT
  test FILE... [--param KEY=VALUE]  Run MCPFabric tests (repeat --param)

Cleanup
  reset                             Wipe world and plugin data, then restart
  destroy                           Delete the session and its artifacts
  prune [--older-than DAYS]         Preview stopped sessions (default 7 days)
                                    Add --apply to delete them across projects

Sessions default to online mode. Use a separate name for offline tests.
Use --id ID instead of --project and --session to target an existing session.
After a worktree moves, use --id ID with status, logs, stop or destroy.
Exit codes: 1 execution, 2 usage/configuration, 3 blocked, 4 timeout.`

const options: Record<string, string[]> = {
  start: ['offline', 'new'], status: [], list: [], deploy: [], restart: [], console: ['expect'],
  logs: ['lines', 'since'], stop: [], reset: [], destroy: [], prune: ['older-than', 'apply'],
  client: [], player: [], test: ['param'],
}

function integer(raw: string | undefined, fallback: number, min: number, max: number, name: string) {
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Failure(2, `--${name} must be an integer between ${min} and ${max}`)
  }
  return n
}

function parse(): Command | undefined {
  const string = { type: 'string' } as const
  const flag = { type: 'boolean' } as const
  const { positionals: [command, ...args], values } = parseArgs({
    allowPositionals: true,
    options: {
      project: string, id: string, session: string, timeout: string, json: flag, help: { ...flag, short: 'h' },
      offline: flag, new: flag, lines: string, since: string, expect: string, 'older-than': string,
      apply: flag, param: { ...string, multiple: true },
    },
  })
  if (!command || command === 'help' || values.help) return
  if (!Object.hasOwn(options, command)) throw new Failure(2, 'Unknown command: ' + command + '. See playtest help.')
  const allowed = ['timeout', 'json', ...options[command]]
  if (command !== 'list' && command !== 'prune') allowed.push('session', 'project')
  const existing = !['start', 'list', 'prune'].includes(command)
  if (existing) allowed.push('id')
  if (values.id && (values.project || values.session)) throw new Failure(2, 'Use --id alone to select a session')
  for (const [key, value] of Object.entries(values)) {
    if (!allowed.includes(key) || value === '') throw new Failure(2, 'Invalid --' + key + ' for ' + command)
  }
  const count = command === 'console' ? 1 : command === 'player' ? (['chat', 'click'].includes(args[0]) ? 2 : 1) : 0
  if (command === 'client' ? args.length < 2 : command === 'test' ? !args.length : args.length !== count) {
    throw new Failure(2, 'Wrong number of arguments for ' + command + '. See playtest help.')
  }
  const seconds = ['deploy', 'start', 'reset', 'restart', 'client'].includes(command) ? 180 : command === 'test' ? 90 : command === 'console' ? 10 : 30
  return {
    command, args, id: values.id ?? (existing && !values.session && !values.project ? process.env.PLAYTEST_SESSION_ID : undefined),
    name: values.session ?? process.env.PLAYTEST_SESSION ?? 'default', project: values.project ?? process.env.PLAYTEST_PROJECT,
    deadline: Date.now() + integer(values.timeout, seconds, 1, 86400, 'timeout') * 1000,
    offline: !!values.offline, exclusive: !!values.new, expect: values.expect,
    lines: integer(values.lines, 80, 1, 10000, 'lines'),
    since: values.since === undefined ? undefined : integer(values.since, 0, 0, Number.MAX_SAFE_INTEGER, 'since'),
    olderThan: integer(values['older-than'], 7, 0, 365000, 'older-than'),
    apply: !!values.apply, params: values.param ?? [],
  }
}

function printResult(command: string, result: Awaited<ReturnType<typeof execute>>) {
  if ('sessions' in result && Array.isArray(result.sessions)) {
    if (!result.sessions.length) console.log('No local sessions.')
    for (const s of result.sessions) {
      console.log(`${s.state.padEnd(9)} ${s.name}  127.0.0.1:${s.port}  ${s.offline ? 'offline' : 'online'}  ${s.root}  ${s.id}`)
      if (s.reason) console.log('  ' + s.reason)
    }
  } else if ('root' in result && 'state' in result && 'name' in result) {
    console.log(`${result.name}  ${result.state}  127.0.0.1:${result.port}  ${result.offline ? 'offline' : 'online'}`)
    const { paper, plugins } = result as Partial<Release>
    if (paper) console.log(`Paper ${paper.version} #${paper.build}  ${plugins?.map(p => p.name + ' ' + p.version).join(', ')}`)
    if (result.reason) console.log(result.reason)
    console.log('ID ' + result.id)
    console.log(result.dir)
  } else if ('lines' in result && Array.isArray(result.lines)) console.log(result.lines.join('\n'))
  else if ('dispatched' in result) console.log(result.matched ?? 'Sent to stdin. Check logs for the outcome.')
  else if (command === 'stop') console.log('Stopped. Session data retained.')
  else if ('destroyed' in result) console.log('Destroyed ' + result.destroyed)
  else console.log(JSON.stringify(result, null, 2))
}

const argv = process.argv.slice(2)
let parsed: Command | undefined
const json = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length).includes('--json')
try {
  const command = parsed = parse()
  if (!command) console.log(json ? JSON.stringify({ ok: true, help }) : help)
  else {
    const result = await execute(await machine(), command)
    if (json) console.log(JSON.stringify({ ok: true, ...result }))
    else printResult(command.command, result)
  }
} catch (error) {
  const code = error instanceof Failure ? error.code :
    String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS') ? 2 : 1
  process.exitCode = code
  const message = error instanceof Error ? error.message : String(error)
  const details = error instanceof Failure ? error.details : {}
  if (parsed?.command === 'console') details.dispatched ??= false
  if (json) console.log(JSON.stringify({ ...details, ok: false, code, error: message }))
  else {
    console.error('playtest: ' + message)
    if (Object.keys(details).length) console.error(JSON.stringify(details, null, 2))
  }
}
