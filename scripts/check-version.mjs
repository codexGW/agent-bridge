import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { root: { type: 'string' } } })
const read = file => readFileSync(resolve(values.root ?? '.', file), 'utf8')
const pkg = JSON.parse(read('package.json')).version
const manifest = JSON.parse(read('extension/manifest.json')).version
const changelog = read('CHANGELOG.md').match(/^##[ \t]+(\d+\.\d+\.\d+)(?=\s|$)/m)?.[1]

if (!changelog || pkg !== manifest || pkg !== changelog) {
  console.error(`Version mismatch (package ${pkg}, manifest ${manifest}, changelog ${changelog})`)
  process.exitCode = 1
} else {
  console.log(`Versions agree (${pkg})`)
}
