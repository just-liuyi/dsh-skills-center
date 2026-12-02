import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * A `useState` call must be unpacked immediately: `var x = React.useState(v)` alone leaves
 * `x` as the hook's array (always truthy) and `setX` undefined — that shipped once as a
 * drawer that opened on mount and could not be closed.
 */
test('every useState in the client half is unpacked into value and setter', async () => {
  const source = await readFile(join(here, '..', 'client.js'), 'utf8')
  const lines = source.split(/\r?\n/)
  const misses = []
  lines.forEach((line, index) => {
    const match = /var\s+(\w+)\s*=\s*React\.useState\s*\(/.exec(line)
    if (!match) return
    const name = match[1]
    const window = lines.slice(index + 1, index + 11).join('\n')
    if (!new RegExp(`\\b${name}\\[0\\]`).test(window) || !new RegExp(`\\b${name}\\[1\\]`).test(window)) {
      misses.push(`${index + 1}: ${line.trim()}`)
    }
  })
  assert.deepEqual(misses, [], `unpacked useState missing for:\n${misses.join('\n')}`)
})
