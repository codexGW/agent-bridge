import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { root: { type: 'string' }, terms: { type: 'string' } } })
const root = resolve(values.root ?? '.')

function* walk(dir = '') {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = join(dir, item.name)
    if (item.isFile()) yield file
    if (item.isDirectory() && !['.git', '.local', 'dist', 'node_modules', '__pycache__'].includes(item.name)) {
      yield* walk(file)
    }
  }
}

const git = spawnSync('git', ['ls-files', '-z', '--', '.'], {
  cwd: root, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8',
})
if (git.error) throw git.error
if (git.status && !git.stderr.includes('not a git repository')) throw Error(git.stderr)
const inGit = !git.status
const files = inGit ? git.stdout.split('\0').filter(Boolean) : [...walk()]

// First two octets of RFC 1918 and shared address space.
const privatePrefix = /10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])/
const patterns = [
  ['personal path', /\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/|(?![A-Za-z0-9._-]))/],
  ['personal path', /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\|(?![A-Za-z0-9._-]))/i],
  ['personal path', /(?:^|[\s"'`(])~[A-Za-z_][A-Za-z0-9._-]*\//],
  ['private address', new RegExp(String.raw`\b(?:${privatePrefix.source})\.\d{1,3}\.\d{1,3}\b`)],
  ['local path', /\.local\//],
  ['private hostname', /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:lan|local|internal|home(?:\.arpa)?|lab|ts\.net)\b/i],
  ['machine name', /\b(?:homelab|lab|proxmox|nas|desktop|laptop|workstation|vm)(?:-?[0-9]+|-[a-z0-9-]*\d+)\b/i],
]

// Optional private term list kept outside Git (default: hygiene-terms in the ignored local folder, or AGENT_BRIDGE_HYGIENE_TERMS).
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const explicitTerms = values.terms ?? process.env.AGENT_BRIDGE_HYGIENE_TERMS
if (explicitTerms !== undefined && !existsSync(explicitTerms)) {
  console.error(`Hygiene terms file does not exist: ${JSON.stringify(explicitTerms)}`)
  process.exit(1)
}
const termsFile = explicitTerms ?? join(root, '.local', 'hygiene-terms')
if (termsFile && existsSync(termsFile)) {
  const custom = readFileSync(termsFile, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
  for (const term of custom) {
    patterns.push(['private term', new RegExp(String.raw`(?<![A-Za-z0-9_])${escapeRe(term)}(?![A-Za-z0-9_])`, 'i')])
  }
}

function scan(file, line, value) {
  for (const [kind, pattern] of patterns) {
    if (pattern.test(value)) {
      console.error(`${file}:${line} contains a ${kind}`)
      process.exitCode = 1
    }
  }
}

let count = 0
for (const file of files) {
  scan(file, 0, file)
  const lines = readFileSync(join(root, file), 'utf8').split(/\r?\n/)
  lines.forEach((line, i) => {
    if (file === '.gitignore' && line === '.local' + '/') return
    if (file === 'scripts/check-hygiene.mjs' && line.includes("join(root, '.local', 'hygiene-terms')")) return
    scan(file, i + 1, line)
  })
  count++
}

// Check HEAD commit message when inside a git repo with commits.
if (inGit) {
  const head = spawnSync('git', ['log', '-1', '--format=%B'], {
    cwd: root, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8',
  })
  if (!head.error && head.status === 0 && head.stdout) {
    head.stdout.split(/\r?\n/).forEach((line, i) => scan('HEAD(commit-message)', i + 1, line))
  }
}

if (!process.exitCode) console.log(`Hygiene OK (${count} files)`)
