// Pings each AI provider separately so you can see which keys work.
// Run: npm run check-ai
import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';

const mask = (k) => (k ? `${k.slice(0, 10)}…(${k.length} chars)` : '(not set)');

async function check(name, key, fn) {
  if (!key) return console.log(`– ${name}: no key in .env`);
  try {
    const t = Date.now();
    const out = await fn();
    console.log(`✓ ${name}: OK in ${Date.now() - t}ms, replied "${String(out).trim().slice(0, 40)}" [key ${mask(key)}]`);
  } catch (e) {
    console.log(`✗ ${name}: ${e.status ?? ''} ${e.message.split('\n')[0].slice(0, 200)} [key ${mask(key)}]`);
  }
}

await check('Claude', process.env.ANTHROPIC_API_KEY, async () => {
  const c = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  const r = await c.messages.create({ model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'Reply with the word pong' }] });
  return r.content[0]?.text;
});

await check('Gemini', process.env.GEMINI_API_KEY, async () => {
  const g = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const r = await g.models.generateContent({ model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', contents: 'Reply with the word pong' });
  return r.text;
});
