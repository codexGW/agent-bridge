import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

const repo = resolve(import.meta.dirname, '../..')

function fixture(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  return root
}

function run(command, args, failure, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  assert.ifError(result.error)
  assert.equal(result.status, failure ? 1 : 0, result.stderr + result.stdout)
  if (failure) assert.match(result.stderr, failure)
  return result.stdout
}

function check(name, root, failure) {
  run(process.execPath, [join(repo, `scripts/check-${name}.mjs`), '--root', root], failure)
}

test('allows downward and acyclic same-layer imports', t => {
  check('cycles', fixture(t, {
    'extension/background.js': "import './tabs.js'",
    'extension/tabs.js': "export * from './dialogs.js'",
    'extension/dialogs.js': "import './desktop.js'",
    'extension/desktop.js': "import './protocol.js'",
    'extension/protocol.js': "// import 'node:fs'",
  }))
})

test('rejects a same-layer cycle', t => {
  check('cycles', fixture(t, {
    'extension/dialogs.js': "import './desktop.js'",
    'extension/desktop.js': "import './dialogs.js'",
  }), /Import cycle/)
})

test('detects cycles between host and MCP modules', t => {
  check('cycles', fixture(t, {
    'host/a.mjs': "import '../mcp/b.mjs'",
    'mcp/b.mjs': "export * from '../host/a.mjs'",
  }), /Import cycle/)
})

test('rejects an upward import', t => {
  check('cycles', fixture(t, {
    'extension/tabs.js': "import {\n read\n} from './pages.js'",
    'extension/pages.js': 'export function read() {}',
  }), /Upward import/)
})

for (const spec of ['node:fs', '../host/a.mjs', '../mcp/b.mjs']) {
  test(`rejects extension import of ${spec}`, t => {
    check('cycles', fixture(t, {
      'extension/background.js': `import '${spec}'`,
    }), /cannot import/)
  })
}

test('keeps the protocol import-free', t => {
  check('cycles', fixture(t, {
    'extension/protocol.js': "import './refs.js'",
  }), /may import nothing/)
})

const version = JSON.stringify({ version: '1.0.0' })
test('checks both manifests against the first changelog release', t => {
  const root = fixture(t, {
    'package.json': version,
    'extension/manifest.json': version,
    'CHANGELOG.md': '# Changes\n\n## 1.0.0\n\n## 0.9.0\n',
  })
  check('version', root)
  writeFileSync(join(root, 'CHANGELOG.md'), '## 1.1.0\n\n## 1.0.0\n')
  check('version', root, /Version mismatch/)
  writeFileSync(join(root, 'CHANGELOG.md'), '## 1.0.0\n')
  writeFileSync(join(root, 'extension/manifest.json'), '{"version":"2.0.0"}')
  check('version', root, /Version mismatch/)
})

test('allows public examples and the local ignore rule', t => {
  check('hygiene', fixture(t, {
    'README.md': 'https://example.org/ 127.0.0.1',
    '.gitignore': '.local' + '/\n',
  }))
})

for (const [index, [label, sample]] of [
  ['personal path', ['', 'home', 'alice', 'secret'].join('/')],
  ['personal path', ['', 'Users', 'example', 'data'].join('/')],
  ['private address', [192, 168, 1, 5].join('.')],
  ['private address', [10, 2, 0, 1].join('.')],
  ['private address', [172, 31, 0, 1].join('.')],
  ['private address', [100, 127, 0, 1].join('.')],
  ['local path', ['.local', 'bin'].join('/')],
  ['private hostname', ['example', 'lan'].join('.')],
  ['machine name', ['lab', '01'].join('-')],
].entries()) {
  test(`hygiene rejects ${label} (sample ${index + 1})`, t => {
    check('hygiene', fixture(t, { 'docs/example.md': sample }), new RegExp(label))
  })
}

test('build creates a clean XPI, drops stale files and rejects version drift', t => {
  const root = fixture(t, {
    [join('extension', 'nested', '.local', 'secret')]: '',
    'extension/test.js': '',
    'extension/node_modules/example.js': '',
    'extension/__pycache__/test.pyc': '',
    'extension/old.js': '',
    'extension/test/example.js': '',
    'extension/example.test.js': '',
  })
  const current = JSON.parse(readFileSync(join(repo, 'package.json'))).version
  cpSync(join(repo, 'package.json'), join(root, 'package.json'))
  cpSync(join(repo, 'extension'), join(root, 'extension'), { recursive: true })
  cpSync(join(repo, 'scripts/build.sh'), join(root, 'scripts/build.sh'))
  const build = failure => run('sh', [join(root, 'scripts/build.sh')], failure)
  build()
  rmSync(join(root, 'extension/old.js'))
  build()
  const archive = join(root, `dist/agent-bridge-${current}.xpi`)
  const entries = run('python3', ['-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as xpi:
    assert xpi.testzip() is None
    print(*xpi.namelist(), sep="\\n")
`, archive]).split('\n')
  for (const file of ['manifest.json', 'background.js', 'protocol.js', 'icons/on.svg', 'icons/off.svg']) {
    assert.ok(entries.includes(file), file)
  }
  assert.doesNotMatch(entries.join(' '), /old\.js|\.local|node_modules|__pycache__|test/)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: current + '-mismatch' }))
  build(/Version mismatch/)
  assert.ok(!existsSync(join(root, `dist/agent-bridge-${current}-mismatch.xpi`)))
})

test('install and uninstall use only a temporary HOME and checkout', t => {
  const root = fixture(t)
  const install = join(root, 'scripts/install.sh')
  cpSync(join(repo, 'scripts/install.sh'), install)
  const env = { ...process.env, HOME: root }
  run('sh', [install], null, { env })
  const file = join(root, '.mozilla/native-messaging-hosts/agent_bridge.json')
  const reg = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(reg.path, join(root, 'host/host.mjs'))
  assert.deepEqual(reg.allowed_extensions, ['agent-bridge@local'])
  run('sh', [install, '--uninstall'], null, { env })
  assert.ok(!existsSync(file))
})
