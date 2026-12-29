import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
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

function check(name, root, failure, extraArgs = [], options = {}) {
  return run(process.execPath, [join(repo, `scripts/check-${name}.mjs`), '--root', root, ...extraArgs], failure, options)
}

test('allows downward, acyclic same-layer imports, and classic receiver scripts', t => {
  check('cycles', fixture(t, {
    'extension/background.js': "import './tabs.js'",
    'extension/tabs.js': "export * from './dialogs.js'",
    'extension/dialogs.js': "import './desktop.js'",
    'extension/desktop.js': "import './protocol.js'",
    'extension/protocol.js': "// import 'node:fs'\n// import('./refs.js')",
    'extension/receiver/outline.js': 'with (globalThis) { void 0 }\n',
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

test('rejects dynamic import() and .cjs modules across extension, host and mcp', t => {
  check('cycles', fixture(t, {
    'extension/background.js': "async function f() { return import('node:fs') }\nvoid f",
  }), /Dynamic import\(\) is disallowed/)
  check('cycles', fixture(t, {
    'extension/protocol.js': "export const x = () => import('./refs.js')",
  }), /Dynamic import\(\) is disallowed/)
  check('cycles', fixture(t, {
    'extension/receiver/entry.js': "void import('./outline.js')",
  }), /Dynamic import\(\) is disallowed/)
  check('cycles', fixture(t, {
    'host/legacy.cjs': 'module.exports = {}',
  }), /CommonJS module not allowed/)
})

const version = JSON.stringify({ version: '1.0.0' })
test('checks both manifests against the top changelog heading strictly', t => {
  const root = fixture(t, {
    'package.json': version,
    'extension/manifest.json': version,
    'CHANGELOG.md': '# Changes\n\n## 1.0.0\n\n## 0.9.0\n',
  })
  check('version', root)
  for (const bad of [
    '## 1.1.0\n\n## 1.0.0\n',
    '## [1.1.0] - 2026-01-01\n\n## 1.0.0\n',
    '## v1.1.0\n\n## 1.0.0\n',
    '## 1.1.0-rc.1\n\n## 1.0.0\n',
  ]) {
    writeFileSync(join(root, 'CHANGELOG.md'), bad)
    check('version', root, /Version mismatch/)
  }
  writeFileSync(join(root, 'CHANGELOG.md'), '## 1.0.0\n')
  writeFileSync(join(root, 'extension/manifest.json'), '{"version":"2.0.0"}')
  check('version', root, /Version mismatch/)
})

test('allows public examples and the local ignore rule', t => {
  check('hygiene', fixture(t, {
    'README.md': 'https://example.org/ 127.0.0.1 ~/bin/tool',
    '.gitignore': '.local' + '/\n',
  }))
})

for (const [index, [label, sample]] of [
  ['personal path', ['', 'home', 'alice', 'secret'].join('/')],
  ['personal path', 'cd ' + ['', 'home', 'alice'].join('/')],
  ['personal path', 'path "' + ['', 'home', 'alice'].join('/') + '" here'],
  ['personal path', ['', 'Users', 'example', 'data'].join('/')],
  ['personal path', 'C:\\' + 'Users\\example\\data'],
  ['personal path', '~alice' + '/secret'],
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

test('hygiene enforces external private terms list and scans HEAD commit message', t => {
  const root = fixture(t, { 'README.md': 'Clean text\n' })
  const termsDir = fixture(t, { 'private-terms.txt': '# private machine names\nmybox-main\n' })
  const termsFile = join(termsDir, 'private-terms.txt')
  check('hygiene', root, null, ['--terms', termsFile])
  writeFileSync(join(root, 'README.md'), 'Deployed on mybox-main today.\n')
  check('hygiene', root, /private term/, ['--terms', termsFile])

  // Verify HEAD commit message scanning in a git repository.
  const gitRoot = fixture(t, { 'README.md': 'Clean text\n' })
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  run('git', ['init', '-b', 'main'], null, { cwd: gitRoot, env: gitEnv })
  run('git', ['add', 'README.md'], null, { cwd: gitRoot, env: gitEnv })
  run('git', ['commit', '-m', 'Mention ' + ['', 'home', 'alice'].join('/')], null, { cwd: gitRoot, env: gitEnv })
  check('hygiene', gitRoot, /HEAD\(commit-message\):1 contains a personal path/)
})

test('build creates a clean XPI, excludes junk, refuses symlinks and rejects version drift', t => {
  const root = fixture(t, {
    [join('extension', 'nested', '.local', 'secret')]: '',
    'extension/.DS_Store': 'junk',
    'extension/.env': 'SECRET=1',
    'extension/.background.js.swp': 'swap',
    'extension/background.js~': 'backup',
    'extension/notes.orig': 'orig',
    'extension/.git/config': 'git',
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
`, archive]).trim().split('\n')
  for (const file of [
    'manifest.json', 'background.js', 'protocol.js', 'tabs.js', 'icons/on.svg', 'icons/off.svg',
    'dialogs.js', 'refs.js', 'pages.js', 'receiver/outline.js', 'receiver/entry.js',
    'actions.js', 'wait.js', 'downloads.js', 'network.js', 'api.js', 'receiver/actions.js', 'receiver/watch.js',
  ]) {
    assert.ok(entries.includes(file), file)
  }
  assert.doesNotMatch(entries.join(' '), /old\.js|\.local|\.DS_Store|\.env|\.swp|~$|\.orig|\.git|node_modules|__pycache__|test/)

  // Symlink anywhere under extension/ must fail the build.
  symlinkSync('/etc/hostname', join(root, 'extension/leak.js'))
  build(/Symlink not allowed/)
  rmSync(join(root, 'extension/leak.js'))

  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: current + '-mismatch' }))
  build(/Version mismatch/)
  assert.ok(!existsSync(join(root, `dist/agent-bridge-${current}-mismatch.xpi`)))
})

test('doctor warns on tilde Zen wrapper and unregistered socket', t => {
  const root = fixture(t, {
    'bin/zen-tilde': '#!/bin/sh\nexec ~/' + ['.local', 'opt', 'zen', 'zen'].join('/') + ' "$@"\n',
  })
  chmodSync(join(root, 'bin/zen-tilde'), 0o755)
  // Headless CI runners lack desktop packages (xdotool, metacity, AT-SPI), so doctor may exit 1.
  const result = spawnSync('sh', [join(repo, 'scripts/doctor.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: root,
      XDG_RUNTIME_DIR: root,
      AGENT_BRIDGE_SOCKET: '',
      ZEN_BIN: join(root, 'bin/zen-tilde'),
    },
  })
  assert.ifError(result.error)
  assert.ok(result.status === 0 || result.status === 1, result.stderr + result.stdout)
  assert.match(result.stdout, /WARN {2}Zen is a shell wrapper using \$HOME or ~\//)
  assert.match(result.stdout, /WARN {2}Native host registration absent/)
  assert.match(result.stdout, /WARN {2}Bridge socket absent/)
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

test('missing explicit hygiene terms are an error for either configuration', t => {
  const root = fixture(t)
  const missing = join(root, 'missing')
  const error = /Hygiene terms file does not exist: .*missing/
  check('hygiene', root, error, ['--terms', missing])
  check('hygiene', root, error, [], { env: { ...process.env, AGENT_BRIDGE_HYGIENE_TERMS: missing } })
})

test('doctor distinguishes a listener with and without matching registration', async t => {
  const root = fixture(t, { 'host/host.mjs': '', 'mcp/server.mjs': '' })
  for (const file of ['doctor.sh', 'install.sh']) cpSync(join(repo, 'scripts', file), join(root, 'scripts', file))
  const env = { ...process.env, HOME: root, XDG_RUNTIME_DIR: root, AGENT_BRIDGE_SOCKET: '', ZEN_BIN: process.execPath }
  const server = createServer().listen(join(root, 'agent-bridge.sock'))
  await once(server, 'listening')
  try {
    const doctor = () => {
      const result = spawnSync('sh', [join(root, 'scripts/doctor.sh')], { encoding: 'utf8', env })
      assert.ifError(result.error)
      assert.ok(result.status === 0 || result.status === 1, result.stderr + result.stdout)
      return result.stdout
    }
    assert.match(doctor(), /WARN {2}Bridge socket listening, but native host is not registered to this checkout/)
    run('sh', [join(root, 'scripts/install.sh')], null, { env })
    assert.match(doctor(), /OK {4}Bridge socket listening \(registered to this checkout\)/)
  } finally {
    server.close()
  }
})
