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

const VALUE_FLAGS = new Set(['--agent', '-a', '--rename', '--metadata', '--subagent', '--source'])

/**
 * Parse a pasted `npx skills add <repo> --skill <name>` command. Anything that is not a
 * skills-CLI add is rejected: the panel only owns that one install path.
 */
export function parseAddCommand(input) {
  const text = String(input || '').trim().replace(/\s+/g, ' ')
  if (!text) throw new Error('请粘贴完整的 npx skills add 命令')
  const match = /^(?:npx|npm\s+exec)\s+skills(?:@[\w.-]+)?\s+add\s+(.+)$/i.exec(text)
  if (!match) throw new Error('只支持 skills CLI：命令需以 “npx skills add” 开头')
  const tokens = (match[1].match(/"[^"]*"|'[^']*'|\S+/g) || []).map((token) => token.replace(/^["']|["']$/g, ''))
  let repo = ''
  let skill = ''
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '--skill' || token === '-s') { skill = tokens[i + 1] || ''; i += 1; continue }
    if (token.startsWith('--skill=')) { skill = token.slice('--skill='.length); continue }
    if (VALUE_FLAGS.has(token)) { i += 1; continue }
    if (token.startsWith('-')) continue
    if (!repo) { repo = token; continue }
  }
  if (!repo) throw new Error('命令里缺少仓库地址')
  const normalized = normalizeRepo(repo)
  if (skill && skill !== '*' && !SKILL_NAME.test(skill)) throw new Error('技能名不合法（小写字母、数字与短横线，或 *）')
  return { repo: normalized, skill: skill || '*' }
}

/** Install one skill with the skills CLI into the universal user directory. */
export async function addCliSkill({ repo, skill, command, home = homedir(), spawn = nodeSpawn, timeoutMs = 300000 } = {}) {
  let source
  let name
  if (typeof command === 'string' && command.trim()) {
    const parsed = parseAddCommand(command)
    source = parsed.repo
    name = parsed.skill
  } else {
    name = String(skill || '').trim()
    if (name !== '*' && !SKILL_NAME.test(name)) throw new Error('技能名不合法（小写字母、数字与短横线，或 * 表示全部）')
    source = normalizeRepo(repo)
  }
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
 * Compare each skill's folder CONTENTS, not commit ids.
 *
 * Skills rarely carry a version, and a repo commit can move without touching the skill
 * folder. Git's tree object id for that folder is a content hash: identical files mean an
 * identical tree. So "update available" means the folder's tree id at HEAD differs from the
 * tree id at the commit recorded in the lock.
 */
const CACHE_TTL_MS = 5 * 60 * 1000
const sharedTreeCache = new Map()

/** Clear the upstream cache; used by tests and after an explicit refresh. */
export function clearCliCheckCache() {
  sharedTreeCache.clear()
}

function cached(cache, key, factory) {
  const hit = cache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.promise
  const promise = Promise.resolve().then(factory)
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, promise })
  promise.catch(() => {
    const current = cache.get(key)
    if (current && current.promise === promise) cache.delete(key)
  })
  return promise
}

async function githubJson(url, { doFetch, token }) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-skills-center' }
  if (token) headers.authorization = `Bearer ${token}`
  const response = await doFetch(url, { headers, signal: AbortSignal.timeout(15000), redirect: 'error' })
  if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? 'rate limited' : `HTTP ${response.status}`)
  return response.json()
}

async function folderTrees(repo, ref, { doFetch, token, cache }) {
  const key = `tree:${repo}@${ref}`
  return cached(cache, key, async () => {
    const url = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`
    const body = await githubJson(url, { doFetch, token })
    const map = new Map()
    for (const entry of Array.isArray(body && body.tree) ? body.tree : []) {
      if (entry && entry.type === 'tree' && typeof entry.path === 'string') map.set(entry.path, entry.sha)
    }
    return { map, truncated: Boolean(body && body.truncated) }
  })
}

async function headRef(repo, { doFetch, token, cache }) {
  return cached(cache, 'head:' + repo, async () => {
    const body = await githubJson(`https://api.github.com/repos/${repo}/commits/HEAD`, { doFetch, token })
    const sha = body && typeof body.sha === 'string' ? body.sha : ''
    if (!sha) throw new Error('no head commit')
    return sha
  })
}

export async function checkCliUpdates(home = homedir(), { doFetch = (...args) => globalThis.fetch(...args), token = process.env.GITHUB_TOKEN, names, cache } = {}) {
  const lock = await readCliSkills(home)
  const only = Array.isArray(names) ? new Set(names.filter((name) => lock[name])) : null
  const targets = Object.keys(lock).filter((name) => !only || only.has(name))
  const out = {}
  if (!targets.length) return out
  const store = cache || sharedTreeCache
  await Promise.all(targets.map(async (name) => {
    const entry = lock[name]
    const parts = repoParts(entry.source)
    if (!parts) { out[name] = { updateAvailable: false, reason: 'unknown source' }; return }
    const folder = entry.skillPath ? entry.skillPath.replace(/\/SKILL\.md$/, '') : ''
    if (!folder) { out[name] = { updateAvailable: false, reason: 'no skill folder' }; return }
    if (!entry.commit) { out[name] = { updateAvailable: false, reason: 'no installed commit' }; return }
    const repo = `${parts.owner}/${parts.repo}`
    try {
      const head = await headRef(repo, { doFetch, token, cache: store })
      const [latest, installed] = await Promise.all([
        folderTrees(repo, head, { doFetch, token, cache: store }),
        folderTrees(repo, entry.commit, { doFetch, token, cache: store }),
      ])
      const current = latest.map.get(folder)
      const before = installed.map.get(folder)
      if (!current || !before) {
        out[name] = { updateAvailable: false, reason: latest.truncated || installed.truncated ? 'tree truncated by GitHub' : 'folder not found upstream' }
        return
      }
      out[name] = { updateAvailable: current !== before, currentTree: current, installedTree: before }
    } catch (error) {
      out[name] = { updateAvailable: false, reason: String((error && error.message) || error).slice(0, 120) }
    }
  }))
  return out
}
