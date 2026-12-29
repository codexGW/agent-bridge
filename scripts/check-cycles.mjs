import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import vm from 'node:vm'

// Ask V8 for static imports and re-exports without executing any project code.
if (!vm.SourceTextModule) {
  const result = spawnSync(process.execPath, [
    '--experimental-vm-modules', '--disable-warning=ExperimentalWarning', ...process.argv.slice(1),
  ], { stdio: 'inherit' })
  process.exit(result.status ?? 1)
}

const { values } = parseArgs({ options: { root: { type: 'string' } } })
const root = resolve(values.root ?? '.')
const layers = new Map([
  ['protocol.js', 'refs.js'], ['desktop.js', 'dialogs.js', 'downloads.js', 'bodies.js', 'network.js'], ['tabs.js'],
  ['pages.js'], ['actions.js', 'settle.js', 'wait.js'], ['api.js'], ['background.js'],
].flatMap((names, layer) => names.map(name => ['extension/' + name, layer])))

// Strip comments and quoted strings so dynamic import() checks avoid prose false positives
// without masking template-literal expressions such as `${import(...)}`.
function stripCommentsAndStrings(src) {
  return src.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g,
    ' ',
  )
}

const graph = new Map()
for (const dir of ['extension', 'host', 'mcp']) {
  const base = join(root, dir)
  if (!existsSync(base)) continue
  for (const name of readdirSync(base, { recursive: true })) {
    const relName = String(name).replaceAll('\\', '/')
    const file = `${dir}/${relName}`
    if (/\.cjs$/.test(relName)) {
      throw Error(`CommonJS module not allowed: ${file}`)
    }
    if (!/\.m?js$/.test(relName)) continue
    // Classic content scripts are not ES modules, but must never use dynamic import().
    const path = join(root, file)
    const source = readFileSync(path, 'utf8')
    if (/\bimport\s*\(/.test(stripCommentsAndStrings(source))) {
      throw Error(`Dynamic import() is disallowed in ${file}`)
    }
    if (file.startsWith('extension/receiver/')) continue
    const mod = new vm.SourceTextModule(source, { identifier: file })
    const imports = mod.moduleRequests?.map(request => request.specifier) ?? mod.dependencySpecifiers
    const edges = []
    for (const spec of imports) {
      if (file === 'extension/protocol.js') throw Error('protocol.js may import nothing')
      const local = /^(?:\.{1,2}\/|\/|file:)/.test(spec)
      const target = local ? relative(root, fileURLToPath(new URL(spec, pathToFileURL(path)))).replaceAll('\\', '/') : spec
      if (dir === 'extension') {
        if (!target.startsWith('extension/')) {
          throw Error(`${file} cannot import ${spec}`)
        }
        if (!layers.has(file) || !layers.has(target)) {
          throw Error(`Unmapped extension layer in ${file} -> ${target}`)
        }
        if (layers.get(target) > layers.get(file)) {
          throw Error(`Upward import ${file} -> ${target}`)
        }
      }
      if (local) edges.push(target)
    }
    graph.set(file, edges)
  }
}

const done = new Set()
const visiting = new Set()
function visit(file) {
  if (done.has(file)) return
  if (visiting.has(file)) throw Error('Import cycle ' + [...visiting, file].join(' -> '))
  visiting.add(file)
  for (const target of graph.get(file) ?? []) visit(target)
  visiting.delete(file)
  done.add(file)
}
for (const file of graph.keys()) visit(file)
console.log(`Import graph OK (${graph.size} modules)`)
