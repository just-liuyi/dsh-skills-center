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


/** Run `npx skills ...` through cmd.exe on Windows (a `.cmd` shim cannot be spawned directly). */
function runCli(args, { home, spawn, timeoutMs, label }) {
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
      finish({ ok: false, error: `${label}超时（${Math.round(timeoutMs / 1000)} 秒）`, output })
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

/** Run a CLI action with a proxy-free copy of the global git config for this child only. */
async function withProxyFreeGit(home, run) {
  let tempDir
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'dsh-cli-git-'))
    let gitConfig = ''
    try { gitConfig = stripProxyConfig(await readFile(join(home, '.gitconfig'), 'utf8')) } catch { gitConfig = '' }
    const configPath = join(tempDir, 'gitconfig')
    await writeFile(configPath, gitConfig, 'utf8')
    const previous = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = configPath
    try {
      return await run()
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = previous
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true })
  }
}

/** Update one CLI-managed skill by running the CLI itself, so the lock and hashes stay consistent. */
export async function updateCliSkill(name, { home = homedir(), spawn = nodeSpawn, timeoutMs = 180000 } = {}) {
  if (!SKILL_NAME.test(String(name || ''))) throw new Error('invalid skill name')
  const lock = await readCliSkills(home)
  if (!lock[name]) throw new Error(`${name} 不是 skills CLI 管理的技能`)
  const result = await withProxyFreeGit(home, () => runCli(['-y', 'skills@latest', 'update', name, '-g', '-y'], { home, spawn, timeoutMs, label: '更新' }))
  return { name, ...result }
}

/** Accept `owner/repo` or an https GitHub URL and normalise it to `owner/repo`. */
export function normalizeRepo(input) {
  const text = String(input || '').trim().replace(/\.git$/i, '')
  const shorthand = /^[\w.-]+\/[\w.-]+$/
  const url = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/?$/i
  if (shorthand.test(text)) return text
  const match = url.exec(text)
  if (match) return `${match[1]}/${match[2]}`
  throw new Error('请填写 GitHub 仓库（owner/repo 或 https://github.com/owner/repo）')
}

/** Install one skill with the skills CLI into the universal user directory. */
export async function addCliSkill({ repo, skill, home = homedir(), spawn = nodeSpawn, timeoutMs = 300000 } = {}) {
  const name = String(skill || '').trim()
  if (name !== '*' && !SKILL_NAME.test(name)) throw new Error('技能名不合法（小写字母、数字与短横线，或 * 表示全部）')
  const source = normalizeRepo(repo)
  const result = await withProxyFreeGit(home, () => runCli(
    ['-y', 'skills@latest', 'add', source, '--skill', name, '-g', '-a', 'universal', '-y', '--copy'],
    { home, spawn, timeoutMs, label: '安装' },
  ))
  return { repo: source, skill: name, ...result }
}

function repoParts(source) {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(String(source || ''))
  return match ? { owner: match[1], repo: match[2] } : null
}

/**
 * Ask GitHub for the newest commit touching each skill's folder and compare it with the
 * commit recorded in the lock. Only a difference means "update available".
 */
export async function checkCliUpdates(home = homedir(), { doFetch = (...args) => globalThis.fetch(...args), token = process.env.GITHUB_TOKEN, names } = {}) {
  const lock = await readCliSkills(home)
  const only = Array.isArray(names) ? new Set(names.filter((name) => lock[name])) : null
  const targets = Object.keys(lock).filter((name) => !only || only.has(name))
  const out = {}
  if (!targets.length) return out
  await Promise.all(targets.map(async (name) => {
    const entry = lock[name]
    const parts = repoParts(entry.source)
    if (!parts) { out[name] = { updateAvailable: false, reason: 'unknown source' }; return }
    const folder = entry.skillPath ? entry.skillPath.replace(/\/SKILL\.md$/, '') : ''
    const url = `https://api.github.com/repos/${parts.owner}/${parts.repo}/commits?${new URLSearchParams({ path: folder, per_page: '1' })}`
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-skills-center' }
    if (token) headers.authorization = `Bearer ${token}`
    try {
      const response = await doFetch(url, { headers, signal: AbortSignal.timeout(8000), redirect: 'error' })
      if (!response.ok) { out[name] = { updateAvailable: false, reason: response.status === 403 || response.status === 429 ? 'rate limited' : `HTTP ${response.status}` }; return }
      const body = await response.json()
      const latest = Array.isArray(body) && body[0] && typeof body[0].sha === 'string' ? body[0].sha : ''
      if (!latest) { out[name] = { updateAvailable: false, reason: 'no commits' }; return }
      const known = String(entry.commit || '')
      out[name] = { updateAvailable: Boolean(known && latest !== known), latest, installed: known }
    } catch (error) {
      out[name] = { updateAvailable: false, reason: String(error && error.message || error).slice(0, 120) }
    }
  }))
  return out
}
