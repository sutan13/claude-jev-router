// @ts-check
// Runs one Codex turn with `codex exec --json` and turns its JSONL events into terminal output.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/**
 * @typedef {object} TurnRequest
 * @property {string} codexBin
 * @property {string} prompt Sent on stdin, so any length and any characters are safe.
 * @property {string | null} threadId Resume this Codex session; null starts a new one.
 * @property {string} [model] Omitted: Codex uses its own configured model.
 * @property {string} [effort]
 * @property {string} sandbox Only applies when starting a session; a resume keeps the session's.
 * @property {string[]} [extraArgs] Passed to `codex exec` as they are, e.g. --skip-git-repo-check.
 */

/**
 * @typedef {object} TurnResult
 * @property {string | null} threadId
 * @property {string} lastMessage The agent's last message, '' when none.
 * @property {{ input: number, cached: number, output: number, reasoning: number } | null} usage
 * @property {number} toolCalls
 * @property {string | null} error
 * @property {boolean} interrupted
 */

/** @param {TurnRequest} req @returns {string[]} */
export function buildExecArgs(req) {
  const args = ['exec', '--json']
  if (req.model) args.push('-m', req.model)
  if (req.effort) args.push('-c', `model_reasoning_effort="${req.effort}"`)
  if (!req.threadId) args.push('-s', req.sandbox)
  args.push(...(req.extraArgs ?? []))
  if (req.threadId) args.push('resume', req.threadId)
  args.push('-')
  return args
}

const dim = (/** @type {string} */ s) => `\x1b[2m${s}\x1b[0m`
const red = (/** @type {string} */ s) => `\x1b[31m${s}\x1b[0m`
const yellow = (/** @type {string} */ s) => `\x1b[33m${s}\x1b[0m`
const cyan = (/** @type {string} */ s) => `\x1b[36m${s}\x1b[0m`

const OUTPUT_LINES = 8

/** @param {string} text */
function tail(text) {
  const lines = text.replace(/\s+$/, '').split('\n')
  const shown = lines.slice(-OUTPUT_LINES)
  const more = lines.length > OUTPUT_LINES ? [`… ${lines.length - OUTPUT_LINES} more lines`] : []
  return [...more, ...shown].map(line => `    ${line}`).join('\n')
}

/**
 * Text to print for one Codex event, or null to print nothing.
 * @param {any} event
 * @returns {string | null}
 */
export function renderEvent(event) {
  const item = event.item
  if (event.type === 'item.started' && item) {
    if (item.type === 'command_execution') return cyan(`$ ${item.command}`)
    if (item.type === 'mcp_tool_call') return cyan(`⚙ ${item.server}.${item.tool}`)
    if (item.type === 'web_search') return cyan(`⌕ ${item.query}`)
    return null
  }
  if (event.type === 'item.completed' && item) {
    switch (item.type) {
      case 'agent_message':
        return `\n${item.text}\n`
      case 'reasoning':
        return item.text ? dim(`· ${item.text.split('\n')[0]}`) : null
      case 'command_execution': {
        const status = item.exit_code === 0 ? dim('  ✓') : red(`  ✗ exit ${item.exit_code ?? item.status}`)
        return item.aggregated_output?.trim() ? `${dim(tail(item.aggregated_output))}\n${status}` : status
      }
      case 'file_change':
        return (item.changes ?? [])
          .map((/** @type {{ kind: string, path: string }} */ c) => `${item.status === 'failed' ? red('✗') : '✎'} ${c.kind} ${c.path}`)
          .join('\n')
      case 'mcp_tool_call':
        return item.status === 'failed' ? red(`  ✗ ${item.error?.message ?? 'failed'}`) : null
      case 'todo_list':
        return (item.items ?? [])
          .map((/** @type {{ completed: boolean, text: string }} */ t) => `  ${t.completed ? '☑' : '☐'} ${t.text}`)
          .join('\n')
      case 'error':
        return yellow(`! ${item.message}`)
      default:
        return null
    }
  }
  if (event.type === 'turn.failed') return red(`✗ ${event.error?.message ?? 'turn failed'}`)
  if (event.type === 'error') return red(`✗ ${event.message}`)
  return null
}

/** Item types that make the agent call the model again. */
const TOOL_ITEMS = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call'])

/**
 * Runs one turn. Resolves when Codex exits; never rejects.
 * @param {TurnRequest} req
 * @param {{ print: (line: string) => void, signal?: AbortSignal, spawnImpl?: typeof spawn }} io
 * @returns {Promise<TurnResult>}
 */
export function runTurn(req, { print, signal, spawnImpl = spawn }) {
  /** @type {TurnResult} */
  const result = { threadId: req.threadId, lastMessage: '', usage: null, toolCalls: 0, error: null, interrupted: false }

  return new Promise(resolve => {
    let child
    try {
      child = spawnImpl(req.codexBin, buildExecArgs(req), { stdio: ['pipe', 'pipe', 'inherit'] })
    } catch (err) {
      result.error = `cannot start ${req.codexBin}: ${err instanceof Error ? err.message : err}`
      resolve(result)
      return
    }

    const onAbort = () => {
      result.interrupted = true
      child.kill('SIGINT')
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', err => {
      result.error = `cannot start ${req.codexBin}: ${err.message}`
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(req.prompt)

    const lines = createInterface({ input: /** @type {NodeJS.ReadableStream} */ (child.stdout) })
    lines.on('line', line => {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        if (line.trim()) print(line)
        return
      }
      if (event.type === 'thread.started' && event.thread_id) result.threadId = event.thread_id
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') result.lastMessage = event.item.text ?? ''
      if (event.type === 'item.completed' && TOOL_ITEMS.has(event.item?.type)) result.toolCalls++
      if (event.type === 'turn.completed' && event.usage) {
        const u = event.usage
        result.usage = {
          input: u.input_tokens ?? 0,
          cached: u.cached_input_tokens ?? 0,
          output: u.output_tokens ?? 0,
          reasoning: u.reasoning_output_tokens ?? 0,
        }
      }
      if (event.type === 'turn.failed') result.error = event.error?.message ?? 'turn failed'
      if (event.type === 'error') result.error = event.message ?? 'error'
      const text = renderEvent(event)
      if (text !== null) print(text)
    })

    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort)
      lines.close()
      if (!result.error && !result.interrupted && code !== 0) result.error = `codex exited with code ${code}`
      resolve(result)
    })
  })
}
