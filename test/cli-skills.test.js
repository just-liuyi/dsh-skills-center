import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { parseCliLock, readCliSkills, stripProxyConfig, updateCliSkill } from '../cli-skills.js'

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
