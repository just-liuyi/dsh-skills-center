/**
 * Skills installed by the `skills` CLI (`npx skills add ...`).
 *
 * The CLI keeps `~/.agents/.skill-lock.json` with each skill's repository, path in
 * that repository and the commit it was installed from. We read that lock so the panel
 * can label those skills and hand updates back to the CLI, which owns the write path,
 * the lock file and the content hashes.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Parse the lock's `skills` object into `{ name: { source, sourceType, skillPath, commit } }`. */
export function parseCliLock(text) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return {} }
  const skills = parsed && typeof parsed.skills === 'object' && parsed.skills ? parsed.skills : {}
  const out = {}
  for (const [name, value] of Object.entries(skills)) {
    if (!SKILL_NAME.test(name) || !value || typeof value !== 'object') continue
    if (typeof value.source !== 'string' || !value.source) continue
    if (value.sourceType && value.sourceType !== 'github') continue
    out[name] = {
      source: value.source,
      sourceType: 'github',
      skillPath: typeof value.skillPath === 'string' ? value.skillPath : '',
      commit: typeof value.commit === 'string' ? value.commit : '',
    }
  }
  return out
}

/** Read the global CLI lock; a missing or unreadable lock simply means "no CLI skills". */
export async function readCliSkills(home = homedir()) {
  try {
    return parseCliLock(await readFile(join(home, '.agents', '.skill-lock.json'), 'utf8'))
  } catch {
    return {}
  }
}

/**
 * A copy of the user's global git config with proxy lines removed.
 *
 * The CLI updates by cloning; a stale `http.<url>.proxy` entry makes that clone fail even
 * though direct HTTPS works. Copying (instead of replacing) keeps credential helpers and
 * identities intact, and the real config is never modified.
 */
export function stripProxyConfig(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/proxy/i.test(line))
    .join('\n')
}

function runNpx(name, { home, spawn, timeoutMs }) {
  const args = ['-y', 'skills@latest', 'update', name, '-g', '-y']
  // Windows cannot spawn a `.cmd` shim without a shell (Node returns EINVAL), so go through cmd.exe.
  const windows = process.platform === 'win32'
  const command = windows ? (process.env.ComSpec || 'cmd.exe') : 'npx'
  const commandArgs = windows ? ['/d', '/s', '/c', `npx ${args.join(' ')}`] : args
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, commandArgs, {
        cwd: home,
        env: { ...process.env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, error: String(error && error.message || error), output: '' })
      return
    }
    let output = ''
    let settled = false
    const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish({ ok: false, error: `更新超时（${Math.round(timeoutMs / 1000)} 秒）`, output })
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => { output = (output + chunk).slice(-4000) })
    child.stderr?.on('data', (chunk) => { output = (output + chunk).slice(-4000) })
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, error: String(error && error.message || error), output }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish(code === 0 ? { ok: true, output } : { ok: false, error: `skills CLI 退出码 ${code}`, output })
    })
  })
}

/**
 * Update one CLI-managed skill by running the CLI itself, so the lock and content
 * hashes stay consistent. Uses a proxy-free copy of the git config for this child only.
 */
export async function updateCliSkill(name, { home = homedir(), spawn = nodeSpawn, timeoutMs = 180000 } = {}) {
  if (!SKILL_NAME.test(String(name || ''))) throw new Error('invalid skill name')
  const lock = await readCliSkills(home)
  if (!lock[name]) throw new Error(`${name} 不是 skills CLI 管理的技能`)
  let tempDir
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'dsh-cli-update-'))
    let gitConfig = ''
    try { gitConfig = stripProxyConfig(await readFile(join(home, '.gitconfig'), 'utf8')) } catch { gitConfig = '' }
    const configPath = join(tempDir, 'gitconfig')
    await writeFile(configPath, gitConfig, 'utf8')
    const previous = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = configPath
    try {
      const result = await runNpx(name, { home, spawn, timeoutMs })
      return { name, ...result }
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = previous
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true })
  }
}
