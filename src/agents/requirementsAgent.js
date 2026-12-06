// RequirementsAgent: reads each shipper email and extracts the special services requested.
//
// Two independent readers:
//   1. AI (Claude → Gemini) understands free text and paraphrases.
//   2. Deterministic keyword rules.
// If they agree, the lane is auto-accepted. If they disagree, the lane is flagged
// for a human on the RFP Response Team to confirm. If AI is down, the rules result is used
// and the run is flagged so a person knows the AI didn't check it.
import { callLLM, AllProvidersDownError, providerStatus } from '../llm/index.js';
import { SERVICES } from '../data/loadWorkbook.js';
import { log } from '../events.js';

const AGENT = 'RequirementsAgent';
const BATCH_SIZE = Number(process.env.REQ_BATCH_SIZE ?? 25);

const RULES = {
  'Temperature controlled (2-8 C)': /\b2\s*(-|–|to|and)\s*8\b|refrigerat|cold[\s-]?chain|temperature[\s-]?controll/i,
  'Dangerous goods': /dangerous[\s-]?goods|hazmat|\bDG\b|hazardous/i,
  'High-value security': /high[\s-]?value|secure handling|security/i,
  'Fragile handling': /fragile/i,
  'Oversized cargo': /oversized|outsized|over[\s-]?dimensional/i,
};

export function extractByRules(text) {
  return SERVICES.filter((s) => RULES[s].test(text));
}

const SYSTEM = `You are an air-freight RFP analyst. For each shipper message, list the special services the shipper requires.
Allowed service names (use these exact strings, nothing else):
${SERVICES.map((s) => `- ${s}`).join('\n')}
Rules:
- "Standard general cargo" or "no special services" means an empty list.
- Requirements apply to every flight leg unless the shipper says otherwise.
- Set "ambiguous": true if the message is unclear, contradictory, or mentions a need that is not in the allowed list; explain in "note".
Respond with JSON only: {"lanes":[{"laneId":"L001","services":["..."],"ambiguous":false,"note":""}]}`;

async function extractBatchWithAI(batch) {
  const prompt = batch.map((l) => `laneId: ${l.laneId} (${l.origin}→${l.destination})\nmessage: ${l.email}`).join('\n---\n');
  const { data, provider } = await callLLM({ system: SYSTEM, prompt, json: true, maxTokens: 4096, agent: AGENT });
  const byId = new Map((data?.lanes ?? []).map((x) => [x.laneId, x]));
  return { byId, provider };
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * @returns {Promise<{lanes: Array, summary: object}>}
 * Each lane gains: requirements[], reqSource, needsReview, reviewReason, aiNote
 */
export async function extractRequirements(lanes) {
  log(AGENT, 'start', `Reading ${lanes.length} shipper messages for special requirements`);
  const batches = [];
  for (let i = 0; i < lanes.length; i += BATCH_SIZE) batches.push(lanes.slice(i, i + BATCH_SIZE));

  let aiUnavailable = false;
  const aiResults = new Map();
  const providersUsed = new Set();

  // No keys at all: say so once instead of failing every batch.
  if (!providerStatus().some((p) => p.configured)) {
    aiUnavailable = true;
    log(AGENT, 'no-ai', 'No AI provider configured (add keys to .env). Using keyword rules for all lanes.', 'warn');
    batches.length = 0;
  }

  // Two batches at a time keeps us inside free-tier rate limits.
  for (let i = 0; i < batches.length; i += 2) {
    const chunk = batches.slice(i, i + 2);
    const settled = await Promise.allSettled(chunk.map(extractBatchWithAI));
    settled.forEach((s, j) => {
      if (s.status === 'fulfilled') {
        providersUsed.add(s.value.provider);
        for (const [k, v] of s.value.byId) aiResults.set(k, v);
      } else {
        if (s.reason instanceof AllProvidersDownError) aiUnavailable = true;
        log(AGENT, 'batch-fail', `Batch ${i + j + 1}: ${s.reason.message}. Using rules for these lanes.`, 'warn');
      }
    });
  }

  const out = lanes.map((lane) => {
    const rules = extractByRules(lane.email);
    const ai = aiResults.get(lane.laneId);
    if (!ai) {
      return { ...lane, requirements: rules, reqSource: 'rules', needsReview: false,
        reviewReason: '', aiNote: 'AI unavailable for this lane; keyword rules used' };
    }
    const aiServices = (ai.services ?? []).filter((s) => SERVICES.includes(s));
    const invalid = (ai.services ?? []).filter((s) => !SERVICES.includes(s));
    const reasons = [];
    if (!sameSet(aiServices, rules)) reasons.push(`AI found [${aiServices.join(', ') || 'none'}], rules found [${rules.join(', ') || 'none'}]`);
    if (ai.ambiguous) reasons.push(`AI flagged ambiguity: ${ai.note || 'no detail'}`);
    if (invalid.length) reasons.push(`AI returned unknown services: ${invalid.join(', ')}`);
    return { ...lane, requirements: aiServices, reqSource: 'ai+rules', needsReview: reasons.length > 0,
      reviewReason: reasons.join('; '), aiNote: ai.note || '' };
  });

  const flagged = out.filter((l) => l.needsReview);
  const summary = {
    total: out.length,
    autoAccepted: out.length - flagged.length,
    needsReview: flagged.length,
    rulesOnly: out.filter((l) => l.reqSource === 'rules').length,
    aiUnavailable,
    providersUsed: [...providersUsed],
  };

  if (aiUnavailable) log(AGENT, 'degraded', 'AI was unavailable for some lanes. A person should spot-check those requirements.', 'human');
  if (flagged.length) log(AGENT, 'review', `${flagged.length} lane(s) need a person to confirm requirements`, 'human', flagged.map((l) => l.laneId));
  log(AGENT, 'done', `${summary.autoAccepted}/${summary.total} lanes auto-accepted`, 'success');
  return { lanes: out, summary };
}

/** Human confirms or overrides the requirements for one lane. */
export function confirmRequirements(lane, services, reviewer = 'RFP team') {
  const clean = services.filter((s) => SERVICES.includes(s));
  log(AGENT, 'confirmed', `${reviewer} set ${lane.laneId} requirements to [${clean.join(', ') || 'none'}]`, 'success');
  return { ...lane, requirements: clean, needsReview: false, reviewReason: '', reqSource: 'human' };
}
