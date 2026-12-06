import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOG_TO_CONSOLE = '0';
process.env.LLM_BASE_DELAY_MS = '1';
const { callLLM, _setProviders, _resetProviders, AllProvidersDownError, providerStatus } = await import('../src/llm/index.js');

const err = (status, message = 'boom') => Object.assign(new Error(message), { status });
function fake(name, responses) {
  const p = { name, calls: 0, available: () => true,
    async call() { const r = responses[Math.min(p.calls++, responses.length - 1)]; if (r instanceof Error) throw r; return r; } };
  return p;
}

beforeEach(() => _resetProviders());
after(() => _resetProviders());

test('primary succeeds', async () => {
  const c = fake('Claude', ['{"ok":1}']), g = fake('Gemini', ['x']);
  _setProviders([c, g]);
  const r = await callLLM({ prompt: 'hi', json: true });
  assert.equal(r.provider, 'Claude'); assert.deepEqual(r.data, { ok: 1 }); assert.equal(g.calls, 0);
});

test('retries transient 529 then succeeds on same provider', async () => {
  const c = fake('Claude', [err(529, 'overloaded'), err(503), 'done']);
  _setProviders([c, fake('Gemini', ['x'])]);
  const r = await callLLM({ prompt: 'hi' });
  assert.equal(r.provider, 'Claude'); assert.equal(c.calls, 3);
});

test('falls back to Gemini when Claude stays down, and opens circuit', async () => {
  const c = fake('Claude', [err(503)]), g = fake('Gemini', ['gem']);
  _setProviders([c, g]);
  const r = await callLLM({ prompt: 'hi' });
  assert.equal(r.provider, 'Gemini'); assert.equal(c.calls, 4); // 1 + 3 retries
  assert.equal(providerStatus()[0].status, 'down (cooling off)');
  await callLLM({ prompt: 'again' });
  assert.equal(c.calls, 4, 'Claude skipped while circuit open');
});

test('non-retryable 401 skips straight to fallback without retries', async () => {
  const c = fake('Claude', [err(401, 'invalid key')]), g = fake('Gemini', ['gem']);
  _setProviders([c, g]);
  const r = await callLLM({ prompt: 'hi' });
  assert.equal(r.provider, 'Gemini'); assert.equal(c.calls, 1);
});

test('network error (no status) is retried', async () => {
  const c = fake('Claude', [Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }), 'ok']);
  _setProviders([c]);
  assert.equal((await callLLM({ prompt: 'hi' })).text, 'ok');
});

test('all providers down throws AllProvidersDownError', async () => {
  _setProviders([fake('Claude', [err(500)]), fake('Gemini', [err(503)])]);
  await assert.rejects(callLLM({ prompt: 'hi' }), AllProvidersDownError);
});

test('parses fenced JSON', async () => {
  _setProviders([fake('Claude', ['Here you go:\n```json\n{"a":[1]}\n```'])]);
  assert.deepEqual((await callLLM({ prompt: 'x', json: true })).data, { a: [1] });
});

test('empty response falls back to next provider without retrying', async () => {
  const c = fake('Claude', ['   ']), g = fake('Gemini', ['real text']);
  _setProviders([c, g]);
  const r = await callLLM({ prompt: 'hi' });
  assert.equal(r.provider, 'Gemini'); assert.equal(c.calls, 1);
});

test('Anthropic SDK connection error is retried and opens the circuit', async () => {
  const connErr = () => Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' });
  const c = fake('Claude', [connErr()]), g = fake('Gemini', ['ok']);
  _setProviders([c, g]);
  const r = await callLLM({ prompt: 'hi' });
  assert.equal(r.provider, 'Gemini'); assert.equal(c.calls, 4);
  assert.equal(providerStatus()[0].status, 'down (cooling off)');
});
