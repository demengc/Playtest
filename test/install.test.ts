import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'playtest-install-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repo = join(home, 'trusted checkout')
  const bin = join(home, '.local/bin')
  const link = join(bin, 'playtest')
  await mkdir(bin, { recursive: true })
  await mkdir(repo)
  for (const name of ['scripts', 'src', 'skills', 'pnpm-lock.yaml', 'package.json']) {
    await cp(join(import.meta.dirname, '..', name), join(repo, name), { recursive: true })
  }
  await writeFile(join(bin, 'pnpm'), `#!/bin/sh
pwd > "$HOME/pnpm.cwd"
test "$#" = 2 && test "$1" = install && test "$2" = --frozen-lockfile && test -z "$FAIL"
`, { mode: 0o700 })
  function install(fail = '') {
    return spawnSync('bash', [join(repo, 'scripts/install.sh'), '--skills'], {
      cwd: home, encoding: 'utf8', env: { HOME: home, PATH: bin + ':/usr/bin:/bin', FAIL: fail },
    })
  }
  return { home, repo, link, install, pnpmCwd: join(home, 'pnpm.cwd') }
}

test('installer refuses a symlinked node_modules before running pnpm or linking the CLI', async t => {
  const { home, repo, link, install, pnpmCwd } = await fixture(t)
  await symlink(home, join(repo, 'node_modules'))
  const result = install()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /node_modules/)
  await assert.rejects(lstat(pnpmCwd), { code: 'ENOENT' })
  await assert.rejects(lstat(link), { code: 'ENOENT' })
})

test('installer migrates only its own previous launcher, after all checks pass', async t => {
  const { home, repo, link, install, pnpmCwd } = await fixture(t)
  const previous = join(repo, 'skills/playtest/scripts/playtest')
  const skill = join(home, '.claude/skills/playtest')
  const codex = join(home, '.agents/skills/playtest')
  await mkdir(join(home, '.claude/skills'), { recursive: true })
  await symlink(previous, link)
  await writeFile(skill, 'personal')
  assert.match(install().stderr, /Conflict/)
  await assert.rejects(lstat(pnpmCwd), { code: 'ENOENT' })
  assert.equal(await readFile(skill, 'utf8'), 'personal')
  assert.equal(await readlink(link), previous)
  await rm(skill)
  assert.equal(install('fail').status, 1)
  assert.equal(await readFile(pnpmCwd, 'utf8'), repo + '\n')
  assert.equal(await readlink(link), previous)
  await assert.rejects(lstat(codex), { code: 'ENOENT' })
  await assert.rejects(lstat(skill), { code: 'ENOENT' })
  assert.equal(install().status, 0)
  assert.equal(install().status, 0)
  assert.equal(await realpath(link), join(repo, 'src/cli.ts'))
  assert.equal(await realpath(skill), join(repo, 'skills/playtest'))
  assert.equal(await realpath(codex), join(repo, 'skills/playtest'))
  await rm(link)
  await symlink(previous + '-other', link)
  assert.match(install().stderr, /Conflict/)
  assert.equal(await readlink(link), previous + '-other')
})
