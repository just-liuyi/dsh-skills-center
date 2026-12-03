import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { addCliSkill, checkCliUpdates, clearCliCheckCache, normalizeRepo, parseAddCommand, parseCliLock, readCliSkills, stripProxyConfig, updateCliSkill } from '../cli-skills.js'

const lock = (skills) => JSON.stringify({ version: 3, skills })

test('the CLI lock is parsed into usable entries and junk is ignored', () => {
  const parsed = parseCliLock(lock({
    'cf-cli': { source: 'cloudflare/skills', sourceType: 'github', skillPath: 'skills/cf-cli/SKILL.md', commit: 'abc' },
    'weird name': { source: 'x/y' },
    gitlab: { source: 'a/b', sourceType: 'gitlab' },
    nopath: { source: 'a/b', sourceType: 'github' },
  }))
  assert.deepEqual(Object.keys(parsed), ['cf-cli', 'nopath'])
  assert.equal(parsed['cf-cli'].source, 'cloudflare/skills')
  assert.equal(parsed['cf-cli'].skillPath, 'skills/cf-cli/SKILL.md')
  assert.equal(parseCliLock('not json')[Object.keys(parseCliLock('not json'))[0]], undefined)
  assert.deepEqual(parseCliLock('{}'), {})
})

test('a proxy-free copy keeps credential helpers and drops proxy lines', () => {
  const source = [
    '[user]',
    '\tname = someone',
    '[http]',
    '\tproxy = http://127.0.0.1:7890',
    '[http "https://github.com"]',
    '\tproxy = http://user:pass@192.168.0.116:2260',
    '[credential]',
    '\thelper = manager',
  ].join('\n')
  const stripped = stripProxyConfig(source)
  assert.ok(!/proxy/i.test(stripped))
  assert.match(stripped, /helper = manager/)
  assert.match(stripped, /name = someone/)
})

test('readCliSkills returns an empty map when the lock is absent', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  assert.deepEqual(await readCliSkills(home), {})
  await mkdir(join(home, '.agents'), { recursive: true })
  await writeFile(join(home, '.agents', '.skill-lock.json'), lock({ 'cf-cli': { source: 'cloudflare/skills', skillPath: 'skills/cf-cli/SKILL.md' } }))
  assert.deepEqual(Object.keys(await readCliSkills(home)), ['cf-cli'])
})

function fakeSpawn(record) {
  return (command, args, options) => {
    record.push({ command, args, options })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => {
      child.stdout.emit('data', 'Installed 1 skill')
      child.emit('close', 0)
    })
    return child
  }
}

test('updating a CLI skill runs the CLI with the skill name and reports its output', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.agents'), { recursive: true })
  await writeFile(join(home, '.agents', '.skill-lock.json'), lock({ 'cf-cli': { source: 'cloudflare/skills' } }))
  await writeFile(join(home, '.gitconfig'), '[http]\n\tproxy = http://127.0.0.1:7890\n')

  const record = []
  const result = await updateCliSkill('cf-cli', { home, spawn: fakeSpawn(record) })
  assert.equal(result.ok, true)
  assert.match(result.output, /Installed 1 skill/)
  assert.equal(record.length, 1)
  const commandLine = [record[0].command].concat(record[0].args).join(' ')
  assert.match(commandLine, /update cf-cli -g -y$/)
  assert.match(commandLine, /skills@latest/)
  assert.match(record[0].options.env.GIT_CONFIG_GLOBAL, /gitconfig$/)

  await assert.rejects(updateCliSkill('unknown-skill', { home, spawn: fakeSpawn([]) }), /不是 skills CLI 管理/)
  await assert.rejects(updateCliSkill('../escape', { home, spawn: fakeSpawn([]) }), /invalid skill name/)
})

test('a failing CLI exit surfaces as an error', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.agents'), { recursive: true })
  await writeFile(join(home, '.agents', '.skill-lock.json'), lock({ 'cf-cli': { source: 'a/b' } }))
  const spawn = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => { child.stderr.emit('data', 'clone failed'); child.emit('close', 1) })
    return child
  }
  const result = await updateCliSkill('cf-cli', { home, spawn })
  assert.equal(result.ok, false)
  assert.match(result.error, /退出码 1/)
  assert.match(result.output, /clone failed/)
})

test('repo input is normalised and rejects anything that is not a GitHub repo', () => {
  assert.equal(normalizeRepo('cloudflare/skills'), 'cloudflare/skills')
  assert.equal(normalizeRepo('https://github.com/cloudflare/skills'), 'cloudflare/skills')
  assert.equal(normalizeRepo('https://github.com/cloudflare/skills.git'), 'cloudflare/skills')
  assert.throws(() => normalizeRepo('cloudflare'), /owner\/repo/)
  assert.throws(() => normalizeRepo('https://gitlab.com/a/b'), /owner\/repo/)
  assert.throws(() => normalizeRepo('a/b; rm -rf /'), /owner\/repo/)
})

test('adding a skill runs the CLI with the universal target', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const record = []
  const result = await addCliSkill({ repo: 'https://github.com/cloudflare/skills', skill: 'cf-cli', home, spawn: fakeSpawn(record) })
  assert.equal(result.ok, true)
  assert.equal(result.repo, 'cloudflare/skills')
  const line = [record[0].command].concat(record[0].args).join(' ')
  assert.match(line, /add cloudflare\/skills --skill cf-cli -g -a universal -y --copy$/)
  await assert.rejects(addCliSkill({ repo: 'a/b', skill: '../x', home, spawn: fakeSpawn([]) }), /技能名不合法/)
  await assert.rejects(addCliSkill({ repo: 'bad', skill: 'x', home, spawn: fakeSpawn([]) }), /owner\/repo/)
})

test('update check compares the skill folder tree at HEAD with the installed commit', async () => {
  clearCliCheckCache()
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  try {
    await mkdir(join(home, '.agents'), { recursive: true })
    await writeFile(join(home, '.agents', '.skill-lock.json'), lock({
      'cf-cli': { source: 'acme/skills', skillPath: 'skills/cf-cli/SKILL.md', commit: 'OLD' },
      'find-skills': { source: 'acme/skills', skillPath: 'skills/find-skills/SKILL.md', commit: 'OLD' },
      broken: { source: 'not-a-repo', skillPath: '', commit: 'x' },
    }))
    const calls = []
    const doFetch = async (url) => {
      calls.push(String(url))
      if (String(url).endsWith('/commits/HEAD')) return { ok: true, async json() { return { sha: 'HEAD1' } } }
      if (String(url).includes('/git/trees/HEAD1')) {
        return { ok: true, async json() { return { tree: [
          { path: 'skills/cf-cli', type: 'tree', sha: 'NEWTREE' },
          { path: 'skills/find-skills', type: 'tree', sha: 'SAMETREE' },
        ] } } }
      }
      if (String(url).includes('/git/trees/OLD')) {
        return { ok: true, async json() { return { tree: [
          { path: 'skills/cf-cli', type: 'tree', sha: 'OLDTREE' },
          { path: 'skills/find-skills', type: 'tree', sha: 'SAMETREE' },
        ] } } }
      }
      return { ok: false, status: 404 }
    }
    const result = await checkCliUpdates(home, { doFetch })
    assert.equal(result['cf-cli'].updateAvailable, true, 'folder content changed')
    assert.equal(result['cf-cli'].currentTree, 'NEWTREE')
    assert.equal(result['find-skills'].updateAvailable, false, 'identical folder tree means no update')
    assert.equal(result.broken.updateAvailable, false)
    assert.match(result.broken.reason, /unknown source/)
    assert.equal(calls.filter((url) => url.includes('/git/trees/OLD')).length, 1, 'the installed tree is fetched once per repo+commit')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('a rate-limited update check reports the reason without claiming an update', async () => {
  clearCliCheckCache()
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  try {
    await mkdir(join(home, '.agents'), { recursive: true })
    await writeFile(join(home, '.agents', '.skill-lock.json'), lock({ 'cf-cli': { source: 'a/b', skillPath: 'skills/cf-cli/SKILL.md', commit: 'x' } }))
    const result = await checkCliUpdates(home, { doFetch: async () => ({ ok: false, status: 403 }) })
    assert.equal(result['cf-cli'].updateAvailable, false)
    assert.match(result['cf-cli'].reason, /rate limited/)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('a pasted npx skills add command is parsed, and other commands are refused', () => {
  assert.deepEqual(parseAddCommand('npx skills add https://github.com/vercel-labs/skills --skill find-skills'), { repo: 'vercel-labs/skills', skill: 'find-skills' })
  assert.deepEqual(parseAddCommand('npx skills add cloudflare/skills --skill cf-cli -g -y'), { repo: 'cloudflare/skills', skill: 'cf-cli' })
  assert.deepEqual(parseAddCommand('npx skills@latest add https://github.com/a/b.git --skill=*'), { repo: 'a/b', skill: '*' })
  assert.deepEqual(parseAddCommand('npx skills add a/b'), { repo: 'a/b', skill: '*' })
  assert.deepEqual(parseAddCommand('npx skills add a/b --agent universal --skill x'), { repo: 'a/b', skill: 'x' })
  assert.throws(() => parseAddCommand('npm install left-pad'), /npx skills add/)
  assert.throws(() => parseAddCommand('npx skills remove foo'), /npx skills add/)
  assert.throws(() => parseAddCommand(''), /请粘贴/)
  assert.throws(() => parseAddCommand('npx skills add --skill x'), /缺少仓库/)
})

test('a command installs through the CLI exactly like the parsed repo/skill', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const record = []
  const result = await addCliSkill({ command: 'npx skills add https://github.com/vercel-labs/skills --skill find-skills', home, spawn: fakeSpawn(record) })
  assert.equal(result.ok, true)
  assert.equal(result.repo, 'vercel-labs/skills')
  assert.equal(result.skill, 'find-skills')
  assert.match([record[0].command].concat(record[0].args).join(' '), /add vercel-labs\/skills --skill find-skills/)
})

test('repeated update checks reuse the cached upstream trees', async () => {
  clearCliCheckCache()
  const home = await mkdtemp(join(tmpdir(), 'dsh-cli-skill-test-'))
  try {
    await mkdir(join(home, '.agents'), { recursive: true })
    await writeFile(join(home, '.agents', '.skill-lock.json'), lock({
      'cf-cli': { source: 'cache/skills', skillPath: 'skills/cf-cli/SKILL.md', commit: 'OLD' },
    }))
    let calls = 0
    const doFetch = async (url) => {
      calls += 1
      if (String(url).endsWith('/commits/HEAD')) return { ok: true, async json() { return { sha: 'HEAD1' } } }
      return { ok: true, async json() { return { tree: [{ path: 'skills/cf-cli', type: 'tree', sha: 'T' }] } } }
    }
    const first = await checkCliUpdates(home, { doFetch })
    assert.equal(first['cf-cli'].updateAvailable, false)
    const afterFirst = calls
    await checkCliUpdates(home, { doFetch })
    assert.equal(calls, afterFirst, 'a second check within the TTL must not hit the network')
  } finally { await rm(home, { recursive: true, force: true }) }
})
