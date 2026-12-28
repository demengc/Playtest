import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('installer migrates only its own previous launcher, after all checks pass', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'playtest-install-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repo = join(home, 'trusted checkout')
  const bin = join(home, '.local/bin')
  const link = join(bin, 'playtest')
  const previous = join(repo, 'skills/playtest/scripts/playtest')
  const skill = join(home, '.claude/skills/playtest')
  await mkdir(bin, { recursive: true })
  await mkdir(join(home, '.claude/skills'), { recursive: true })
  await mkdir(repo)
  for (const name of ['scripts', 'src', 'skills', 'pnpm-lock.yaml', 'package.json']) {
    await cp(join(import.meta.dirname, '..', name), join(repo, name), { recursive: true })
  }
  await writeFile(join(bin, 'pnpm'), '#!/bin/sh\ntest "$*" = "install --frozen-lockfile" && test -z "$FAIL"\n', { mode: 0o700 })
  function install(fail = '') {
    return spawnSync('bash', [join(repo, 'scripts/install.sh'), '--skills'], {
      cwd: home, encoding: 'utf8', env: { HOME: home, PATH: bin + ':/usr/bin:/bin', FAIL: fail },
    })
  }
  await symlink(previous, link)
  await writeFile(skill, 'personal')
  assert.match(install().stderr, /Conflict/)
  assert.equal(await readlink(link), previous)
  await rm(skill)
  assert.equal(install('fail').status, 1)
  assert.equal(await readlink(link), previous)
  assert.equal(install().status, 0)
  assert.equal(install().status, 0)
  assert.equal(await realpath(link), join(repo, 'src/cli.ts'))
  assert.equal(await realpath(skill), join(repo, 'skills/playtest'))
  await rm(link)
  await symlink(previous + '-other', link)
  assert.match(install().stderr, /Conflict/)
  assert.equal(await readlink(link), previous + '-other')
})
