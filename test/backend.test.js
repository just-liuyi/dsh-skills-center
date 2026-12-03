import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, mkdir, readFile, readdir, rename as nativeRename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { dispatch } from '../index.js'
import { assertSameVolume, createSourcesManager, renameWithRetry, parseGitHubSource, parseSource, safeRepoPath, parseSkillMetadata, packageHash } from '../skills-sources.js'

const sha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex')
const markdown = (name, body = 'Version one', user = true) => `---\nname: ${name}\ndescription: >-\n  A useful skill\n  with multiple lines\n${user ? '' : 'user-invocable: false\n'}---\n\n${body}\n`
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

async function environment(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sources-test-'))
  const previousHome = process.env.DSH_HOME
  const previousAgents = process.env.DSH_AGENTS_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = join(dir, 'home')
  process.env.DSH_AGENTS_HOME = join(dir, 'agents')
  const versions = new Map()
  const first = new Map([
    ['skills/alpha/SKILL.md', markdown('alpha')],
    ['skills/alpha/references/help.md', '# Help\n'],
    ['skills/alpha/scripts/example.js', 'throw new Error("must never execute")\n'],
    ['skills/beta/SKILL.md', markdown('beta', 'Beta', false)],
  ])
  versions.set(A, first)
  let current = A
  let failPath = null
  let unsafe = false
  let directoryResponse = { query: 'alpha', searchType: 'fuzzy', skills: [{ id: 'acme/skills/alpha', source: 'acme/skills', skillId: 'alpha', name: 'Alpha skill', installs: 123 }], count: 1 }
  const requests = []
  globalThis.fetch = async (url, options = {}) => {
    requests.push(String(url))
    assert.ok(options.signal, 'network request has cancellation/timeout')
    assert.equal(options.redirect, 'error')
    const parsed = new URL(url)
    if (parsed.hostname === 'www.skills.sh' && parsed.pathname === '/api/search') {
      const response = typeof directoryResponse === 'function' ? await directoryResponse(parsed, options) : directoryResponse
      return response instanceof Response ? response : Response.json(response)
    }
    if (parsed.hostname === 'api.github.com') {
      if (parsed.pathname === '/repos/acme/skills') return Response.json({ default_branch: 'main' })
      if (parsed.pathname.startsWith('/repos/acme/skills/commits/')) return Response.json({ sha: current })
      if (parsed.pathname.startsWith('/repos/acme/skills/git/trees/')) {
        const snapshot = versions.get(parsed.pathname.split('/').at(-1))
        const tree = [...snapshot].map(([path, text]) => ({ path, type: 'blob', mode: '100644', size: Buffer.byteLength(text), sha: sha(text) }))
        if (unsafe) tree.push({ path: 'skills/alpha/../escape.txt', type: 'blob', mode: '100644', size: 1, sha: sha('x') })
        return Response.json({ tree, truncated: false })
      }
    }
    if (parsed.hostname === 'raw.githubusercontent.com') {
      const [, owner, repo, commit, ...path] = parsed.pathname.split('/')
      assert.equal(owner, 'acme'); assert.equal(repo, 'skills')
      assert.match(commit, /^[a-f0-9]{40}$/, 'downloads use immutable full commit SHA')
      const key = path.map(decodeURIComponent).join('/')
      if (key === failPath) return new Response('not found', { status: 404 })
      const value = versions.get(commit)?.get(key)
      return value === undefined ? new Response('not found', { status: 404 }) : new Response(value)
    }
    throw new Error(`Unexpected fetch ${url}`)
  }
  const ctx = { get: (key) => key === 'workingDirectory' ? { defaultDirectory: dir } : undefined }
  const rpc = async (action, payload = {}) => {
    const response = await dispatch(ctx, action, payload)
    assert.equal(response.ok, true, response.error)
    return response.value
  }
  const error = async (action, payload, regex) => {
    const response = await dispatch(ctx, action, payload)
    assert.equal(response.ok, false)
    assert.match(response.error, regex)
  }
  const root = join(process.env.DSH_HOME, 'skills')
  const statePath = join(process.env.DSH_HOME, 'dsh-skills-center', 'sources.json')
  t.after(async () => {
    globalThis.fetch = previousFetch
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
    if (previousAgents === undefined) delete process.env.DSH_AGENTS_HOME; else process.env.DSH_AGENTS_HOME = previousAgents
    assert.equal(resolve(dir, '..'), resolve(tmpdir()))
    assert(basename(dir).startsWith('dsh-sources-test-'))
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, root, statePath, rpc, error, requests, first, versions, setCurrent: (value) => { current = value }, setFail: (value) => { failPath = value }, setUnsafe: () => { unsafe = true }, setDirectory: (value) => { directoryResponse = value } }
}

test('GitHub source parsing, restricted paths and common folded frontmatter', () => {
  assert.equal(parseGitHubSource('acme/skills').url, 'https://github.com/acme/skills')
  assert.equal(parseGitHubSource('https://github.com/acme/skills/tree/main/skills/alpha').subdir, 'skills/alpha')
  assert.equal(parseGitHubSource('https://github.com/acme/skills/blob/main/skills/alpha/SKILL.md').single, true)
  const slash = parseGitHubSource('https://github.com/acme/skills/tree/main/skills?ref=feature%2Fnext')
  assert.equal(slash.ref, 'feature/next')
  assert.equal(parseGitHubSource(slash.url).ref, 'feature/next')
  for (const value of ['https://example.com/repo', 'http://github.com/acme/skills', 'https://user:pass@github.com/acme/skills', 'https://github.com/acme/skills/blob/main/README.md', 'https://github.com/acme/skills/tree/main/%2e%2e%2fescape']) assert.throws(() => parseGitHubSource(value))
  for (const value of ['../escape', 'a/../../b', 'a\\b', '/root', 'a/C:evil', 'a/NUL.txt', 'a/name.', 'a//b']) assert.throws(() => safeRepoPath(value))
  assert.equal(parseSkillMetadata(markdown('alpha')).description, 'A useful skill with multiple lines')
  const one = new Map([['SKILL.md', Buffer.from(markdown('alpha'))]])
  const two = new Map([['SKILL.md', Buffer.from(markdown('alpha').replace('---\n\n', 'disable-model-invocation: true\nuser-invocable: false\n---\n\n'))]])
  assert.equal(packageHash(one), packageHash(two), 'invocation toggles do not count as local content edits')
})

test('skills.sh URLs map to the same GitHub identity and reject unsupported site entries', () => {
  const github = parseGitHubSource('acme/skills')
  for (const url of ['https://skills.sh/acme/skills/alpha', 'https://www.skills.sh/acme/skills/alpha']) {
    const source = parseSource(url)
    assert.equal(source.id, github.id)
    assert.equal(source.url, github.url)
    assert.equal(source.directoryUrl, 'https://www.skills.sh/acme/skills/alpha')
    assert.equal(source.directorySkill, 'alpha')
  }
  assert.equal(parseSource('https://www.skills.sh/acme/skills').id, github.id)
  assert.throws(() => parseSource('https://www.skills.sh/'), /搜索/)
  assert.throws(() => parseSource('https://skills.sh/site/developers.cloudflare.com/cloudflare'), /网站域名/)
  for (const value of ['http://skills.sh/acme/skills/alpha', 'https://user@skills.sh/acme/skills/alpha', 'https://skills.sh/acme/skills/alpha?url=https://evil.test', 'https://skills.sh/acme/skills/alpha/extra', 'https://skills.sh.evil.test/acme/skills/alpha']) assert.throws(() => parseSource(value))
})

const fileError = (code) => Object.assign(new Error(`injected ${code}`), { code })
function directManager(env, fileOperations = {}) {
  return createSourcesManager({
    home: dirname(env.root), fileOperations,
    listLocal: async () => {
      let entries
      try { entries = await readdir(env.root, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return { rows: [] }; throw error }
      const rows = []
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const path = join(env.root, entry.name, 'SKILL.md')
        const data = parseSkillMetadata(await readFile(path, 'utf8'))
        rows.push({ name: data.name, description: data.description, path, provider: 'filesystem', writable: true, modelInvocable: data['disable-model-invocation'] !== 'true', userInvocable: data['user-invocable'] !== 'false' })
      }
      return { rows }
    },
  })
}

test('rename retries only lock errors and has a fixed 1550ms default maximum wait', async () => {
  const waits = []
  let attempts = 0
  await renameWithRetry('from', 'to', { renameOperation: async () => { if (++attempts < 3) throw fileError(attempts === 1 ? 'EPERM' : 'EBUSY') }, wait: async (ms) => { waits.push(ms) } })
  assert.equal(attempts, 3)
  assert.deepEqual(waits, [50, 100])
  waits.length = 0; attempts = 0
  await assert.rejects(renameWithRetry('from', 'to', { renameOperation: async () => { attempts++; throw fileError('EACCES') }, wait: async (ms) => { waits.push(ms) } }), (error) => error.code === 'EACCES' && /已重试 5 次/.test(error.message) && /可能/.test(error.message))
  assert.equal(attempts, 6)
  assert.equal(waits.reduce((sum, ms) => sum + ms, 0), 1550)
  for (const code of ['EXDEV', 'EEXIST', 'ENOENT', 'ENOTDIR']) {
    let count = 0
    await assert.rejects(renameWithRetry('from', 'to', { renameOperation: async () => { count++; throw fileError(code) }, wait: async () => { assert.fail('non-transient error must not wait') } }), { code })
    assert.equal(count, 1)
  }
})

test('rename calls within one transaction share a budget below two seconds', async () => {
  const budget = { remainingMs: 1800 }, waits = []
  let count = 0
  await renameWithRetry('from', 'to', { budget, renameOperation: async () => { if (++count < 6) throw fileError('EPERM') }, wait: async (ms) => { waits.push(ms) } })
  await assert.rejects(renameWithRetry('backup', 'original', { budget, renameOperation: async () => { throw fileError('EBUSY') }, wait: async (ms) => { waits.push(ms) } }), { code: 'EBUSY' })
  assert.equal(waits.reduce((sum, ms) => sum + ms, 0), 1700)
  assert.equal(budget.remainingMs, 100)
})


test('a junctioned bundle is listed as a linked skill: toggle allowed, edit and delete refused', async (t) => {
  const env = await environment(t)
  // The real files live outside the scanned root, like an official CLI's managed copy.
  const managed = join(env.dir, 'managed', 'linked-skill')
  await mkdir(managed, { recursive: true })
  await writeFile(join(managed, 'SKILL.md'), markdown('linked-skill'))
  await mkdir(env.root, { recursive: true })
  await symlink(managed, join(env.root, 'linked-skill'), 'junction')

  const catalog = await env.rpc('catalog')
  const row = catalog.skills.rows.find((item) => item.name === 'linked-skill')
  assert.ok(row, 'a junction must not be skipped by the scan')
  assert.equal(row.linked, true)
  assert.equal(row.writable, false, 'a linked bundle is never writable through the panel')
  assert.match(row.linkTarget, /managed[\\/]linked-skill$/)

  await env.error('skill.save', { name: 'linked-skill', description: 'x', content: 'y' }, /链接/)
  await env.error('skill.remove', { name: 'linked-skill' }, /链接/)

  // Toggling is allowed: it writes the frontmatter the host already reads.
  await env.rpc('skill.setInvocation', { name: 'linked-skill', enabled: false })
  const after = (await env.rpc('catalog')).skills.rows.find((item) => item.name === 'linked-skill')
  assert.equal(after.modelInvocable, false)
  assert.equal(after.linked, true)

  // The junction and its target both still exist.
  assert.ok(await lstat(join(env.root, 'linked-skill')))
  assert.ok((await lstat(managed)).isDirectory())
})

test('legacy install RPCs are gone from the action surface', async (t) => {
  const env = await environment(t)
  const ctx = { get: (key) => key === 'workingDirectory' ? { defaultDirectory: env.dir } : undefined }
  for (const action of ['source.search', 'source.preview', 'source.add', 'source.install', 'source.check', 'tools.list']) {
    const response = await dispatch(ctx, action, {})
    assert.equal(response.ok, false, action + ' must not be callable')
    assert.match(response.error, /unknown action/)
  }
})

test('source.remove deletes the source record together with the skills it manages', async (t) => {
  const env = await environment(t)
  const skillDir = join(env.root, 'alpha')
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), markdown('alpha'))
  await mkdir(dirname(env.statePath), { recursive: true })
  await writeFile(env.statePath, JSON.stringify({
    version: 1,
    sources: [{ id: 's1', label: 'acme/skills', url: 'https://github.com/acme/skills', ref: 'main', commit: A }],
    installations: {
      alpha: { sourceId: 's1', directory: skillDir, enabled: true, originalInvocation: { modelInvocable: true, userInvocable: true } },
    },
    invocations: { [join(skillDir, 'SKILL.md')]: { modelInvocable: true } },
  }))

  const value = await env.rpc('source.remove', { id: 's1' })
  assert.deepEqual(value.removed, ['alpha'])
  await assert.rejects(lstat(skillDir))
  const state = JSON.parse(await readFile(env.statePath, 'utf8'))
  assert.equal(state.sources.length, 0)
  assert.deepEqual(state.installations, {})

  const missing = await dispatch({ get: (key) => key === 'workingDirectory' ? { defaultDirectory: env.dir } : undefined }, 'source.remove', { id: 's1' })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /来源不存在/)
})
