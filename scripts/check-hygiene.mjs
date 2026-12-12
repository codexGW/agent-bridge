import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { root: { type: 'string' } } })
const root = resolve(values.root ?? '.')

function* walk(dir = '') {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = join(dir, item.name)
    if (item.isFile()) yield file
    if (item.isDirectory() && !['.git', 'dist', 'node_modules', '__pycache__'].includes(item.name)) {
      yield* walk(file)
    }
  }
}

const git = spawnSync('git', ['ls-files', '-z', '--', '.'], {
  cwd: root, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8',
})
if (git.error) throw git.error
if (git.status && !git.stderr.includes('not a git repository')) throw Error(git.stderr)
const files = git.status ? walk() : git.stdout.split('\0').filter(Boolean)

// First two octets of RFC 1918 and shared address space.
const privatePrefix = /10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])/
const patterns = [
  ['personal path', /\/(?:home|Users)\/[^/\r\n]+\//],
  ['private address', new RegExp(String.raw`\b(?:${privatePrefix.source})\.\d{1,3}\.\d{1,3}\b`)],
  ['local path', /\.local\//],
  ['private hostname', /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:lan|local|internal|home(?:\.arpa)?|lab|ts\.net)\b/i],
  ['machine name', /\b(?:homelab|lab|pve|proxmox|nas|desktop|laptop|workstation|vm)(?:-?[0-9]+|-[a-z0-9-]*\d+)\b/i],
]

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
    scan(file, i + 1, line)
  })
  count++
}
if (!process.exitCode) console.log(`Hygiene OK (${count} files)`)
