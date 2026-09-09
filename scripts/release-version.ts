import { readFile, writeFile, appendFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'

const bump = process.env.BUMP
if (!['major', 'minor', 'patch'].includes(bump ?? '')) throw new Error('Invalid version bump')
const pkg = JSON.parse(await readFile('package.json', 'utf8'))
const canonical = `git+https://github.com/${process.env.GITHUB_REPOSITORY}.git`
if (pkg.repository?.url !== canonical) {
  throw new Error(
    `Set package.json repository.url to ${canonical} and configure the matching npm trusted publisher before release`,
  )
}
let latest: string
try {
  latest = execFileSync('npm', ['view', pkg.name, 'version'], { encoding: 'utf8' }).trim()
} catch {
  throw new Error(
    'This workflow requires an already published npm package; it does not guess the initial version',
  )
}
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(latest))
  throw new Error('Registry version is not strict stable semver')
pkg.version = latest
await writeFile('package.json', JSON.stringify(pkg, null, 2) + '\n')
execFileSync('npm', ['version', bump!, '--no-git-tag-version'], { stdio: 'inherit' })
const next = JSON.parse(await readFile('package.json', 'utf8')).version
await appendFile(process.env.GITHUB_OUTPUT!, `version=${next}\ntag=v${next}\n`)
