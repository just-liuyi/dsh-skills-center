import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'client.js'), 'utf8')

function count(pattern) {
  return (source.match(pattern instanceof RegExp ? pattern : new RegExp(pattern, 'g')) || []).length
}

/**
 * These guard the wiring that broke twice: a duplicated install button, and lists that
 * rendered the raw collection instead of the filtered one.
 */
test('the add-skill entry appears exactly once', () => {
  assert.equal(count(/onClick: openAddSkill/g), 1, 'only the filter-row button may open the add drawer')
})

test('every tab list renders the filtered collection', () => {
  assert.match(source, /packagesVisible\.map\(renderComponentRow\)/)
  assert.match(source, /skippedVisible\.map\(/)
  assert.match(source, /managedVisible\.map\(/)
  assert.match(source, /readOnlyVisible\.map\(/)
  assert.doesNotMatch(source, /comp\.packages\.map\(renderComponentRow\)/, 'components must not render the unfiltered list')
})

test('switching tabs clears both the search term and the status filter', () => {
  assert.match(source, /setTab\(id\); setFilter\('all'\); setQuery\(''\)/)
  assert.match(source, /setTab\(n\); setFilter\('all'\); setQuery\(''\)/)
})

test('the status filter offers enabled and disabled counts from the same total', () => {
  assert.match(source, /value: 'off', label: text\.filter\.off, count: totalCount - activeCount/)
  assert.match(source, /text\.stats\(totalCount, activeCount\)/)
})

test('no leftover dead styles, strings or variables from the old install flow', () => {
  for (const dead of ['sw-add-drawer', 'sw-skill-section', 'sw-comp-head', 'sw-comp-toolbar', 'sw-toolbar', 'sw-directory', 'sw-preview-']) {
    assert.equal(source.includes(dead), false, 'dead class still present: ' + dead)
  }
  assert.equal(source.includes('repoRequired'), false)
  assert.equal(source.includes('skillRequired'), false)
  assert.doesNotMatch(source, /var meta = comp\./)
})

function blockKeys(src, name) {
  const at = src.indexOf(name + ': {')
  if (at < 0) return new Set()
  const open = src.indexOf('{', at)
  let depth = 0
  let end = open
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
  }
  const body = src.slice(open + 1, end)
  const keys = new Set()
  const re = /(?:^|,)\s*([A-Za-z_][\w]*)\s*:/g
  let m
  while ((m = re.exec(body))) keys.add(m[1])
  return keys
}

test('every referenced text.online / text.components key still exists', () => {
  const onlineKeys = blockKeys(source, 'online')
  const compKeys = blockKeys(source, 'components')
  assert.ok(onlineKeys.size > 10, 'online strings block parsed')
  const missing = []
  for (const m of source.matchAll(/text\.online\.([A-Za-z_][\w]*)/g)) {
    if (!onlineKeys.has(m[1])) missing.push('online.' + m[1])
  }
  for (const m of source.matchAll(/text\.components\.([A-Za-z_][\w]*)/g)) {
    if (!compKeys.has(m[1])) missing.push('components.' + m[1])
  }
  assert.deepEqual([...new Set(missing)], [], 'referenced keys missing from strings: ' + [...new Set(missing)].join(', '))
})
