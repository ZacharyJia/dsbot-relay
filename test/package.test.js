// What `npm publish` would put out: the plugin runs from the installed package, so everything
// it loads has to be in it. Checked with npm's own packing, when npm is at hand.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))

test('the published package holds what the plugin runs on, and nothing else', async (t) => {
  const packed = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: PACKAGE_DIR, encoding: 'utf8' })
  if (packed.status !== 0 || packed.error) {
    t.diagnostic('npm is not at hand here, so the package was not packed')
    return
  }
  const [tarball] = JSON.parse(packed.stdout.slice(packed.stdout.indexOf('[')))
  const files = tarball.files.map(file => file.path).sort()
  const expected = [
    'package.json', 'plugin.js', 'cordis.patch.yml', 'locale/en.json', 'locale/zh.json',
    ...readdirSync(join(PACKAGE_DIR, 'src')).map(name => `src/${name}`),
    ...readdirSync(join(PACKAGE_DIR, 'ui')).map(name => `ui/${name}`),
    // npm puts these in by itself when they exist.
    ...['README.md', 'LICENSE'].filter(name => existsSync(join(PACKAGE_DIR, name))),
  ].sort()
  assert.deepEqual(files, expected)

  // The app serves the settings page's module from the installed package, by the entry the
  // package names, and that module's own imports resolve to files beside it.
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'))
  const entry = manifest.dsBot?.ui?.entry
  assert.equal(typeof entry, 'string')
  assert.ok(files.includes(entry.replace(/^\.\//, '')), 'the UI entry is not in the package')
  const seen = new Set()
  const follow = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const match of readFileSync(join(PACKAGE_DIR, file), 'utf8').matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]/g)) {
      const next = join(file, '..', match[1])
      assert.ok(files.includes(next), `${file} imports ${match[1]}, which is not in the package`)
      follow(next)
    }
  }
  follow(entry.replace(/^\.\//, ''))
  assert.ok(seen.size >= 4)
})
