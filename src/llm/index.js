// LLM gateway: Claude first, Gemini as fallback.
//
// Resilience:
//  - Retries with exponential backoff + jitter on transient errors
//    (429 rate limit, 5xx, 529 overloaded, timeouts, network errors).
//  - Non-transient errors (bad key, bad request) skip straight to the next provider.
//  - Circuit breaker: a provider that just failed is skipped for CIRCUIT_COOLDOWN_MS,
//    so a "service down" outage doesn't cost a full retry cycle on every call.
//  - If every provider is down, throws AllProvidersDownError. Callers then fall back
//    to deterministic rules and flag the result for human review.
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import { log } from '../events.js';

const cfg = () => ({
  claudeModel: process.env.CLAUDE_MODEL || 'claude-haiku-5-5',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  maxRetries: Number(process.env.LLM_MAX_RETRIES ?? 3),
  baseDelayMs: Number(process.env.LLM_BASE_DELAY_MS ?? 1000),
  timeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? 30000),
  cooldownMs: Number(process.env.CIRCUIT_COOLDOWN_MS ?? 60000),
});

export class AllProvidersDownError extends Error {
  constructor(errors) {
    super('All LLM providers unavailable: ' + errors.map((e) => `${e.provider}: ${e.message}`).join(' | '));
    this.name = 'AllProvidersDownError';
    this.errors = errors;
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const RETRYABLE_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

function isRetryable(err) {
  if (!err) return false;
  const status = err.status ?? err.statusCode ?? err.code;
  if (typeof status === 'number') return RETRYABLE_STATUS.has(status);
  if (RETRYABLE_CODES.has(err.code) || RETRYABLE_CODES.has(err.cause?.code)) return true;
  const msg = String(err.message || '').toLowerCase();
  if (/^APIConnection(Timeout)?Error$/.test(err.name)) return true; // Anthropic SDK: network failure, no status
  return /timeout|timed out|fetch failed|network|connection error|connection refused|overloaded|unavailable|socket hang up/.test(msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Providers -------------------------------------------------------------
// Each provider: { name, available(), call({system, prompt, json, maxTokens}) -> string }

let anthropic, gemini;

const claudeProvider = {
  name: 'Claude',
  available: () => Boolean(process.env.ANTHROPIC_API_KEY),
  async call({ system, prompt, maxTokens }) {
    // SDK retries disabled: this gateway owns retry + fallback logic.
    anthropic ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: cfg().timeoutMs });
    const res = await anthropic.messages.create({
      model: cfg().claudeModel,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: prompt }],
    });
    return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  },
};

const geminiProvider = {
  name: 'Gemini',
  available: () => Boolean(process.env.GEMINI_API_KEY),
  async call({ system, prompt, json, maxTokens }) {
    gemini ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const res = await withTimeout(
      gemini.models.generateContent({
        model: cfg().geminiModel,
        contents: prompt,
        config: {
          systemInstruction: system,
          maxOutputTokens: maxTokens,
          ...(json ? { responseMimeType: 'application/json' } : {}),
        },
      }),
      cfg().timeoutMs,
    );
    return res.text;
  },
};

function withTimeout(p, ms) {
  let t;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(`timed out after ${ms}ms`), { code: 'ETIMEDOUT' })), ms); }),
  ]);
}

let providers = [claudeProvider, geminiProvider];
/** Test hook: replace providers with fakes. */
export function _setProviders(list) { providers = list; circuit.clear(); }
export function _resetProviders() { providers = [claudeProvider, geminiProvider]; circuit.clear(); }

// ---- Circuit breaker -------------------------------------------------------
const circuit = new Map(); // provider name -> timestamp until which it is skipped
const isOpen = (name) => (circuit.get(name) ?? 0) > Date.now();
export const providerStatus = () =>
  providers.map((p) => ({
    name: p.name,
    configured: p.available(),
    status: !p.available() ? 'not configured' : isOpen(p.name) ? 'down (cooling off)' : 'up',
  }));

// ---- Public API ------------------------------------------------------------

/**
 * Call an LLM with retry + fallback.
 * @returns {Promise<{text: string, data?: any, provider: string}>}
 */
export async function callLLM({ system, prompt, json = false, maxTokens = 2048, agent = 'LLM' }) {
  const { maxRetries, baseDelayMs, cooldownMs } = cfg();
  const errors = [];

  for (const p of providers) {
    if (!p.available()) {
      errors.push({ provider: p.name, message: 'no API key configured' });
      continue;
    }
    if (isOpen(p.name)) {
      log(agent, 'skip', `${p.name} is marked down (circuit open); skipping`, 'warn');
      errors.push({ provider: p.name, message: 'circuit open' });
      continue;
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        log(agent, 'call', `${p.name}${attempt ? ` (retry ${attempt}/${maxRetries})` : ''}`);
        const text = await p.call({ system, prompt, json, maxTokens });
        // An empty answer is useless: treat as a provider failure (no retry, try the next provider).
        if (!text || !String(text).trim()) throw Object.assign(new Error('empty response from model'), { code: 'EMPTY_RESPONSE' });
        const out = { text, provider: p.name };
        if (json) out.data = parseJson(text);
        log(agent, 'ok', `${p.name} responded`, 'success');
        return out;
      } catch (err) {
        const retry = isRetryable(err) && attempt < maxRetries;
        const status = err.status ?? err.code ?? '';
        if (retry) {
          const delay = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * baseDelayMs * 0.3);
          log(agent, 'retry', `${p.name} failed (${status} ${err.message}); retrying in ${delay}ms`, 'warn');
          await sleep(delay);
          continue;
        }
        log(agent, 'fail', `${p.name} unavailable (${status} ${err.message})`, 'error');
        errors.push({ provider: p.name, message: err.message });
        if (isRetryable(err)) circuit.set(p.name, Date.now() + cooldownMs); // outage, not a bug
        break;
      }
    }
    const next = providers[providers.indexOf(p) + 1];
    if (next) log(agent, 'fallback', `Falling back from ${p.name} to ${next.name}`, 'warn');
  }

  log(agent, 'down', 'No LLM provider available; caller will use rule-based fallback', 'error');
  throw new AllProvidersDownError(errors);
}

/** Extract JSON from a model response (tolerates ```json fences and surrounding prose). */
function parseJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : text).trim();
  try { return JSON.parse(body); } catch {}
  const start = body.search(/[[{]/);
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
  if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
  throw new Error('Model response was not valid JSON');
}
