// @ts-check
// Settings come from, in order of priority: command-line flags, environment variables,
// the config file (~/.config/jev-codex/config.json or $JEV_CODEX_CONFIG), then DEFAULTS.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { EFFORTS, TIERS } from './router.mjs'
import { DEFAULTS } from './session.mjs'

const MODES = ['auto', 'suggest', 'off']
const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access']

export const USAGE = `jev-codex: Codex with TypeSafe Jev picking the model and effort for every prompt

Usage: jev-codex [options] [first prompt]

Options:
  --mode <auto|suggest|off>   auto switches model and effort; suggest only shows Jev's pick
  --sandbox <mode>            read-only | workspace-write (default) | danger-full-access
  --resume <session id>       continue an existing Codex session
  --codex <path>              the codex binary (default: codex on PATH)
  --skip-git-repo-check       let Codex run outside a Git repository
  -h, --help                  show this help

In the session:
  /jev                        status, last decision, token use per model
  /jev auto|suggest|off       change mode
  /jev pin <luna|sol|astra> [effort]   force a tier (Jev is not asked); /jev unpin
  /new                        start a new Codex session
  /exit                       quit (or Ctrl+D)
  A line ending in \\ continues on the next line; pasted text is sent as one prompt.

Settings: TYPESAFE_API_KEY (required for routing), and an optional JSON config file at
~/.config/jev-codex/config.json or $JEV_CODEX_CONFIG. See README.md.`

/**
 * @typedef {object} CliOptions
 * @property {import('./session.mjs').Mode} [mode]
 * @property {string} [sandbox]
 * @property {string} [resume]
 * @property {string} [codex]
 * @property {boolean} skipGitRepoCheck
 * @property {boolean} help
 * @property {string} prompt
 */

/** @param {string[]} argv @returns {CliOptions} */
export function parseArgs(argv) {
  /** @type {CliOptions} */
  const opts = { skipGitRepoCheck: false, help: false, prompt: '' }
  const words = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    const value = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${arg} needs a value`)
      return v
    }
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--skip-git-repo-check') opts.skipGitRepoCheck = true
    else if (arg === '--mode') opts.mode = /** @type {any} */ (oneOf('--mode', value(), MODES))
    else if (arg === '--sandbox') opts.sandbox = oneOf('--sandbox', value(), SANDBOXES)
    else if (arg === '--resume') opts.resume = value()
    else if (arg === '--codex') opts.codex = value()
    else if (arg === '--') words.push(...argv.slice(i + 1)), (i = argv.length)
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg} (see --help)`)
    else words.push(arg)
  }
  opts.prompt = words.join(' ')
  return opts
}

/** @param {string} name @param {string} value @param {string[]} allowed */
function oneOf(name, value, allowed) {
  if (!allowed.includes(value)) throw new Error(`${name} must be one of ${allowed.join(', ')}`)
  return value
}

/**
 * @param {{ env: Record<string, string | undefined>, readFile?: (path: string) => string }} src
 * @returns {{ config: import('./session.mjs').Config, sandbox: string, codexBin: string, file: string | null }}
 */
export function loadConfig({ env, readFile = path => readFileSync(path, 'utf8') }) {
  const path = env.JEV_CODEX_CONFIG || join(env.HOME || homedir(), '.config', 'jev-codex', 'config.json')
  /** @type {Record<string, any>} */
  let file = {}
  let found = null
  try {
    file = JSON.parse(readFile(path))
    found = path
  } catch (err) {
    const code = /** @type {any} */ (err)?.code
    // A missing file is fine; a broken one is not.
    if (code !== 'ENOENT' || env.JEV_CODEX_CONFIG) throw new Error(`cannot read ${path}: ${/** @type {Error} */ (err).message}`)
  }

  const num = (/** @type {string} */ key, /** @type {number} */ fallback) => {
    const v = file[key]
    if (v === undefined) return fallback
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`${path}: ${key} must be a number ≥ 0`)
    return v
  }
  const pick = (/** @type {string} */ key, /** @type {readonly string[]} */ allowed, /** @type {string} */ fallback) => {
    const v = file[key]
    if (v === undefined) return fallback
    return oneOf(`${path}: ${key}`, String(v), [...allowed])
  }

  const models = { ...DEFAULTS.models }
  for (const tier of TIERS) {
    const v = file.models?.[tier]
    if (v !== undefined) {
      if (typeof v !== 'string' || !v) throw new Error(`${path}: models.${tier} must be a model id`)
      models[tier] = v
    }
  }

  return {
    config: {
      apiKey: env.TYPESAFE_API_KEY || (typeof file.apiKey === 'string' ? file.apiKey : ''),
      mode: /** @type {any} */ (pick('mode', MODES, DEFAULTS.mode)),
      riskTolerance: num('riskTolerance', DEFAULTS.riskTolerance),
      minEffort: /** @type {any} */ (pick('minEffort', EFFORTS, DEFAULTS.minEffort)),
      maxEffort: /** @type {any} */ (pick('maxEffort', EFFORTS, DEFAULTS.maxEffort)),
      jevModel: typeof file.jevModel === 'string' && file.jevModel ? file.jevModel : DEFAULTS.jevModel,
      jevTimeoutMs: num('jevTimeoutMs', DEFAULTS.jevTimeoutMs),
      models,
      cacheGuardTokens: num('cacheGuardTokens', DEFAULTS.cacheGuardTokens),
      cacheTtlMinutes: num('cacheTtlMinutes', DEFAULTS.cacheTtlMinutes),
    },
    sandbox: pick('sandbox', SANDBOXES, 'workspace-write'),
    codexBin: env.JEV_CODEX_BIN || (typeof file.codex === 'string' && file.codex ? file.codex : 'codex'),
    file: found,
  }
}
