import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir, machine, type, release } from 'node:os'
import { join, dirname, delimiter, isAbsolute } from 'node:path'

// Read only the installed, offline model catalog. Keep project configs,
// account files, plugins and the web process environment out of the helper.
function discover() {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    try {
      const cli = realpathSync(join(dir, 'codex'))
      const pkg = JSON.parse(readFileSync(join(dirname(cli), '../package.json'), 'utf8'))
      if (pkg.name === '@openai/codex' && /^[\w.+-]+$/.test(pkg.version)) return { cli, version: pkg.version }
    } catch {}
  }
}
const installation = discover()
let models
function catalog() {
  if (models) return models
  models = new Map()
  if (!installation) return models
  let home
  try {
    home = mkdtempSync(join(tmpdir(), 'dsh-catalog-'))
    const raw = execFileSync(process.execPath, [installation.cli, 'debug', 'models', '--bundled'], {
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
      timeout: 5000,
      maxBuffer: 16000000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const entry of JSON.parse(raw).models) models.set(entry.slug, entry)
  } catch {
    /* Standalone DSH installations use ordinary function tools. */
  } finally {
    if (home) rmSync(home, { recursive: true, force: true })
  }
  return models
}
export function profile(model) {
  const slug = model.id.split('/').at(-1)
  if (!/^gpt-|^o[1-9]/.test(slug) && model.api !== 'openai-codex-responses') return
  return catalog().get(slug) ?? { slug }
}
function system() {
  try {
    const data = readFileSync('/etc/os-release', 'utf8')
    const name = data.match(/^ID=["']?([\w-]+)/m)?.[1]
    const version = data.match(/^VERSION_ID=["']?([\d.]+)/m)?.[1]
    if (name && version)
      return (
        name[0].toUpperCase() + name.slice(1) + ' ' + [...version.split('.'), '0', '0'].slice(0, 3).join('.')
      )
  } catch {}
  return type() + ' ' + release()
}
export function clientIdentity() {
  const name = process.env.DSH_CODEX_CLIENT === 'exec' ? 'codex_exec' : 'codex-tui'
  const term =
    process.env.TERM && process.env.TERM !== 'dumb' && /^[\w.+-]+$/.test(process.env.TERM)
      ? process.env.TERM
      : 'unknown'
  const version = installation?.version
  return {
    name,
    agent:
      version &&
      name +
        '/' +
        version +
        ' (' +
        system() +
        '; ' +
        machine() +
        ') ' +
        term +
        ' (' +
        name +
        '; ' +
        version +
        ')',
  }
}
