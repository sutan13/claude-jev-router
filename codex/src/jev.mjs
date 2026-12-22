// @ts-check
import { JEV_URL } from './router.mjs'

/**
 * Asks TypeSafe Jev for a routing decision. Never throws: on any failure it returns the
 * reason, and the caller keeps the model already in use.
 * @param {{ key: string, body: unknown, timeoutMs: number, fetchImpl?: typeof fetch, url?: string }} opts
 * @returns {Promise<{ answers: import('./router.mjs').JevAnswers } | { error: string }>}
 */
export async function askJev({ key, body, timeoutMs, fetchImpl = fetch, url = JEV_URL }) {
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: stop.signal,
    })
    const text = await res.text()
    if (!res.ok) return { error: `TypeSafe answered ${res.status}: ${text.slice(0, 200)}` }
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed.answers !== 'object') return { error: 'TypeSafe sent no answers' }
    return { answers: parsed.answers }
  } catch (err) {
    if (stop.signal.aborted) return { error: `timeout after ${timeoutMs} ms` }
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}
