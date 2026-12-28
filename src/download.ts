import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { digest, directory, Failure, remaining, type Machine } from './core.ts'

export async function download(m: Machine, url: string, sha256: string, deadline: number): Promise<string> {
  const parsed = URL.parse(url)
  if (!/^[a-f0-9]{64}$/.test(sha256) || parsed?.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Failure(2, 'Downloads require HTTPS and a lowercase SHA-256 digest')
  }
  const source = parsed.origin + ' (SHA-256 ' + sha256.slice(0, 12) + ')'
  const dir = join(m.cache, 'downloads')
  await directory(dir)
  const path = join(dir, sha256 + '.jar')
  const cached = await readFile(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (cached && digest(cached) === sha256) return path
  const signal = AbortSignal.timeout(remaining(deadline))
  const temp = path + '.' + randomUUID()
  try {
    const response = await fetch(url, {
      signal,
      headers: { 'User-Agent': 'Playtest/0.1 (https://github.com/demengc/Playtest)' },
    })
    if (!response.ok) throw new Failure(1, 'HTTP ' + response.status + ' fetching ' + source)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (digest(bytes) !== sha256) throw new Failure(1, 'SHA-256 mismatch for ' + source)
    await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, path)
    return path
  } catch (error) {
    if (signal.aborted) throw new Failure(4, 'Download timed out: ' + source)
    if (error instanceof Failure) throw error
    throw new Failure(1, 'Cannot download ' + source + '. Check network access and cache permissions.')
  } finally {
    await rm(temp, { force: true })
  }
}
