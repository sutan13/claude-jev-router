import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildExecArgs, renderEvent, runTurn } from '../src/codex.mjs'
import { loadConfig, parseArgs } from '../src/config.mjs'

const FAKE = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'jev-codex-'))
after(() => rmSync(dir, { recursive: true, force: true }))

/** Runs the fake codex with node, whatever binary name the request carries. */
const spawnFake = (mode, log) => (_bin, args, opts) =>
  spawn(process.execPath, [FAKE, ...args], { ...opts, env: { ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_LOG: log } })

const strip = text => text.replace(/\x1b\[[0-9;]*m/g, '')

test('a new session sets the sandbox; a resume does not, and puts the options before `resume`', () => {
  assert.deepEqual(buildExecArgs({ codexBin: 'codex', prompt: 'p', threadId: null, model: 'gpt-6-luna', effort: 'low', sandbox: 'workspace-write' }), [
    'exec', '--json', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="low"', '-s', 'workspace-write', '-',
  ])
  assert.deepEqual(
    buildExecArgs({ codexBin: 'codex', prompt: 'p', threadId: 't1', model: 'gpt-6.2-sol', effort: 'high', sandbox: 'workspace-write', extraArgs: ['--skip-git-repo-check'] }),
    ['exec', '--json', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="high"', '--skip-git-repo-check', 'resume', 't1', '-'],
  )
  assert.deepEqual(buildExecArgs({ codexBin: 'codex', prompt: 'p', threadId: 't1', sandbox: 'read-only' }), ['exec', '--json', 'resume', 't1', '-'])
})

test('a turn runs codex, sends the prompt on stdin, and reports thread, reply, usage and tool calls', async () => {
  const log = join(dir, 'ok.log')
  const printed = []
  const result = await runTurn(
    { codexBin: 'codex', prompt: 'rename "foo" to `bar`\nplease', threadId: null, model: 'gpt-6-luna', effort: 'low', sandbox: 'workspace-write' },
    { print: line => printed.push(strip(line)), spawnImpl: spawnFake('ok', log) },
  )
  assert.equal(result.error, null)
  assert.equal(result.threadId, 'thread-new')
  assert.equal(result.lastMessage, 'done: rename "foo" to `bar`\nplease')
  assert.deepEqual(result.usage, { input: 9000, cached: 6000, output: 120, reasoning: 40 })
  assert.equal(result.toolCalls, 2)

  const call = JSON.parse(readFileSync(log, 'utf8').trim())
  assert.equal(call.stdin, 'rename "foo" to `bar`\nplease')
  assert.deepEqual(call.args.slice(0, 4), ['exec', '--json', '-m', 'gpt-6-luna'])

  const out = printed.join('\n')
  assert.match(out, /\$ ls/)
  assert.match(out, /a\.txt/)
  assert.match(out, /✎ update a\.txt/)
  assert.match(out, /done: rename/)
})

test('a resumed turn keeps the thread id', async () => {
  const result = await runTurn(
    { codexBin: 'codex', prompt: 'next', threadId: 'thread-42', sandbox: 'workspace-write' },
    { print: () => {}, spawnImpl: spawnFake('ok', join(dir, 'resume.log')) },
  )
  assert.equal(result.threadId, 'thread-42')
})

test('a failed turn reports Codex’s message', async () => {
  const printed = []
  const result = await runTurn(
    { codexBin: 'codex', prompt: 'x', threadId: null, model: 'nope', sandbox: 'workspace-write' },
    { print: line => printed.push(strip(line)), spawnImpl: spawnFake('fail', join(dir, 'fail.log')) },
  )
  assert.equal(result.error, 'model not available')
  assert.match(printed.join('\n'), /model not available/)
})

test('non-JSON output is passed through, not fatal', async () => {
  const printed = []
  const result = await runTurn(
    { codexBin: 'codex', prompt: 'x', threadId: null, sandbox: 'workspace-write' },
    { print: line => printed.push(strip(line)), spawnImpl: spawnFake('garbage', join(dir, 'garbage.log')) },
  )
  assert.equal(result.error, null)
  assert.ok(printed.includes('not json at all'))
})

test('aborting a turn interrupts codex', async () => {
  const stop = new AbortController()
  const pending = runTurn(
    { codexBin: 'codex', prompt: 'long', threadId: null, sandbox: 'workspace-write' },
    { print: () => {}, signal: stop.signal, spawnImpl: spawnFake('hang', join(dir, 'hang.log')) },
  )
  setTimeout(() => stop.abort(), 300)
  const result = await pending
  assert.equal(result.interrupted, true)
  assert.equal(result.threadId, 'thread-new')
})

test('a missing codex binary is reported, not thrown', async () => {
  const result = await runTurn(
    { codexBin: join(dir, 'no-such-codex'), prompt: 'x', threadId: null, sandbox: 'workspace-write' },
    { print: () => {} },
  )
  assert.match(result.error, /cannot start/)
})

test('renderEvent shows failed commands, todo lists and warnings', () => {
  const failed = strip(renderEvent({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', aggregated_output: '', exit_code: 1 } }))
  assert.match(failed, /✗ exit 1/)
  const todo = strip(renderEvent({ type: 'item.completed', item: { type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }] } }))
  assert.equal(todo, '  ☑ a\n  ☐ b')
  assert.match(strip(renderEvent({ type: 'item.completed', item: { type: 'error', message: 'careful' } })), /! careful/)
  assert.equal(renderEvent({ type: 'turn.started' }), null)
})

test('parseArgs reads options and the first prompt', () => {
  const opts = parseArgs(['--mode', 'suggest', '--sandbox', 'read-only', '--resume', 't9', 'fix', 'the', 'bug'])
  assert.equal(opts.mode, 'suggest')
  assert.equal(opts.sandbox, 'read-only')
  assert.equal(opts.resume, 't9')
  assert.equal(opts.prompt, 'fix the bug')
  assert.throws(() => parseArgs(['--mode', 'turbo']), /--mode must be one of/)
  assert.throws(() => parseArgs(['--nope']), /unknown option/)
})

test('loadConfig: env key wins, file settings apply, bad values are refused', () => {
  const file = JSON.stringify({ apiKey: 'from-file', maxEffort: 'max', models: { luna: 'my-mini' }, cacheTtlMinutes: 60, sandbox: 'read-only' })
  const { config, sandbox } = loadConfig({ env: { HOME: '/h', TYPESAFE_API_KEY: 'from-env' }, readFile: () => file })
  assert.equal(config.apiKey, 'from-env')
  assert.equal(config.maxEffort, 'max')
  assert.equal(config.models.luna, 'my-mini')
  assert.equal(config.models.sol, 'gpt-6.2-sol')
  assert.equal(config.cacheTtlMinutes, 60)
  assert.equal(sandbox, 'read-only')

  const missing = () => {
    throw Object.assign(new Error('nope'), { code: 'ENOENT' })
  }
  assert.equal(loadConfig({ env: { HOME: '/h' }, readFile: missing }).config.apiKey, '')
  assert.throws(() => loadConfig({ env: { HOME: '/h' }, readFile: () => '{"maxEffort":"huge"}' }), /maxEffort must be one of/)
  assert.throws(() => loadConfig({ env: { HOME: '/h' }, readFile: () => '{bad json' }), /cannot read/)
})
