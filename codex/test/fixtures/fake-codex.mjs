// A stand-in for `codex exec --json`: records how it was called and prints a fixed turn.
// FAKE_CODEX_LOG: append {args, stdin} as one JSON line. FAKE_CODEX_MODE: ok | fail | hang | garbage.
import { appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => (stdin += chunk))
process.stdin.on('end', () => {
  if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify({ args, stdin })}\n`)
  const emit = event => process.stdout.write(`${JSON.stringify(event)}\n`)
  const resumeAt = args.indexOf('resume')
  const threadId = resumeAt >= 0 ? args[resumeAt + 1] : 'thread-new'
  const mode = process.env.FAKE_CODEX_MODE ?? 'ok'

  emit({ type: 'thread.started', thread_id: threadId })
  emit({ type: 'turn.started' })
  if (mode === 'hang') {
    process.on('SIGINT', () => process.exit(130))
    setInterval(() => {}, 1000)
    return
  }
  if (mode === 'fail') {
    emit({ type: 'turn.failed', error: { message: 'model not available' } })
    process.exit(1)
  }
  if (mode === 'garbage') process.stdout.write('not json at all\n')
  emit({ type: 'item.started', item: { id: '1', type: 'command_execution', command: 'ls', aggregated_output: '', exit_code: null, status: 'in_progress' } })
  emit({ type: 'item.completed', item: { id: '1', type: 'command_execution', command: 'ls', aggregated_output: 'a.txt\nb.txt\n', exit_code: 0, status: 'completed' } })
  emit({ type: 'item.completed', item: { id: '2', type: 'file_change', changes: [{ path: 'a.txt', kind: 'update' }], status: 'completed' } })
  emit({ type: 'item.completed', item: { id: '3', type: 'agent_message', text: `done: ${stdin.trim()}` } })
  emit({ type: 'turn.completed', usage: { input_tokens: 9000, cached_input_tokens: 6000, cache_write_input_tokens: 0, output_tokens: 120, reasoning_output_tokens: 40 } })
})
