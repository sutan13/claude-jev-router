#!/usr/bin/env node
// @ts-check
import { createInterface } from 'node:readline'
import { runTurn } from '../src/codex.mjs'
import { USAGE, loadConfig, parseArgs } from '../src/config.mjs'
import { describe } from '../src/router.mjs'
import { Session } from '../src/session.mjs'

const dim = (/** @type {string} */ s) => `\x1b[2m${s}\x1b[0m`
const bold = (/** @type {string} */ s) => `\x1b[1m${s}\x1b[0m`

/** Lines that arrive this close together are one paste, sent as one prompt. */
const PASTE_GAP_MS = 40

async function main() {
  let opts, loaded
  try {
    opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      console.log(USAGE)
      return
    }
    loaded = loadConfig({ env: process.env })
  } catch (err) {
    console.error(`jev-codex: ${err instanceof Error ? err.message : err}`)
    process.exitCode = 2
    return
  }

  const session = new Session({ ...loaded.config, mode: opts.mode ?? loaded.config.mode })
  const sandbox = opts.sandbox ?? loaded.sandbox
  const codexBin = opts.codex ?? loaded.codexBin
  const extraArgs = opts.skipGitRepoCheck ? ['--skip-git-repo-check'] : []
  /** @type {string | null} */
  let threadId = opts.resume ?? null

  const print = (/** @type {string} */ line) => process.stdout.write(`${line}\n`)
  print(bold('jev-codex') + dim(` · mode ${session.mode} · sandbox ${sandbox}${threadId ? ` · resume ${threadId}` : ''}`))
  if (!session.cfg.apiKey) print(dim('jev: no TypeSafe API key (set TYPESAFE_API_KEY): Codex keeps its own model'))
  print(dim('/jev for status, /exit to quit'))

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '› ' })
  /** @type {AbortController | null} */
  let turn = null

  /** @param {string} prompt */
  async function send(prompt) {
    const started = Date.now()
    const route = await session.route(prompt, started)
    const label = route.decision ? describe(route.decision) : 'jev → keep'
    const runs = route.model ? `${route.model}${route.effort ? ` · ${route.effort}` : ''}` : 'codex default'
    print(dim(`${label}${route.notice ? ` [${route.notice}]` : ''} ▸ ${runs}`))

    turn = new AbortController()
    const result = await runTurn(
      { codexBin, prompt, threadId, model: route.model, effort: route.effort, sandbox, extraArgs },
      { print, signal: turn.signal },
    )
    turn = null

    // A failed resume or start returns no thread id: keep the one we had.
    if (result.threadId) threadId = result.threadId
    session.record({ prompt, route, lastMessage: result.lastMessage, toolCalls: result.toolCalls, usage: result.usage }, Date.now())

    if (result.interrupted) print(dim('interrupted'))
    else if (result.error) print(`\x1b[31mjev-codex: ${result.error}\x1b[0m`)
    if (result.usage) {
      const u = result.usage
      print(dim(`${runs} · in ${u.input} (cached ${u.cached}) · out ${u.output} · ${((Date.now() - started) / 1000).toFixed(1)}s`))
    }
  }

  /**
   * Runs a command line like `/jev pin luna`. Returns null when the line is not a command
   * (so `/etc/hosts is broken` is still a prompt), false to quit.
   * @param {string} line @returns {boolean | null}
   */
  function command(line) {
    const [name = '', ...args] = line.trim().split(/\s+/)
    if (name === '/exit' || name === '/quit') return false
    if (name === '/help') print(USAGE)
    else if (name === '/new') {
      threadId = null
      session.reset()
      print(dim('new Codex session'))
    } else if (name === '/jev') {
      print(session.command(args))
      if (threadId) print(`session  ${threadId}`)
    } else return null
    return true
  }

  /** @param {string} text @returns {Promise<boolean>} false to quit */
  async function handle(text) {
    const input = text.trim()
    if (!input) return true
    // A command takes only its own line; lines after it (piped or pasted) are handled next.
    const [first = '', ...rest] = input.split('\n')
    const ran = command(first)
    if (ran === false) return false
    if (ran === true) return rest.length ? handle(rest.join('\n')) : true
    await send(input)
    return true
  }

  // Collect lines: a trailing backslash continues, and a paste arrives as a burst of lines.
  /** @type {string[]} */
  let buffer = []
  /** @type {NodeJS.Timeout | null} */
  let timer = null
  let busy = false

  let closing = false
  const quit = () => {
    if (threadId) print(dim(`\nCodex session ${threadId}: jev-codex --resume ${threadId}`))
    process.exit(process.exitCode ?? 0)
  }

  const flush = async () => {
    timer = null
    const text = buffer.join('\n')
    buffer = []
    busy = true
    const keepGoing = await handle(text)
    busy = false
    if (!keepGoing) return closing ? quit() : rl.close()
    // Lines typed or piped during the turn make the next prompt.
    if (buffer.length) {
      timer = setTimeout(flush, PASTE_GAP_MS)
      return
    }
    if (closing) return quit()
    rl.prompt()
  }

  rl.on('line', line => {
    if (busy) {
      buffer.push(line)
      return
    }
    if (line.endsWith('\\')) {
      buffer.push(line.slice(0, -1))
      if (timer) clearTimeout(timer)
      timer = null
      rl.setPrompt('… ')
      rl.prompt()
      rl.setPrompt('› ')
      return
    }
    buffer.push(line)
    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, PASTE_GAP_MS)
  })

  // Ctrl+C stops a running turn; at the prompt it clears the line, and a second one quits.
  let lastInterrupt = 0
  const interrupt = () => {
    if (turn) return turn.abort()
    const now = Date.now()
    if (now - lastInterrupt < 2000) return rl.close()
    lastInterrupt = now
    if (!busy) buffer = []
    rl.write(null, { ctrl: true, name: 'u' })
    print(dim('\n(Ctrl+C again or /exit to quit)'))
    if (!busy) rl.prompt()
  }
  rl.on('SIGINT', interrupt)
  process.on('SIGINT', interrupt)

  // End of input (Ctrl+D, or the end of piped text): finish what is pending, then quit.
  rl.on('close', () => {
    closing = true
    if (timer) {
      clearTimeout(timer)
      void flush()
    } else if (!busy) quit()
  })

  if (opts.prompt) {
    busy = true
    await handle(opts.prompt)
    busy = false
    if (buffer.length) {
      timer = setTimeout(flush, PASTE_GAP_MS)
      return
    }
    if (closing) return quit()
  }
  rl.prompt()
}

main()
