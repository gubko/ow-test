// Central event bus that feeds the "Agent orchestration" panel.
// Every agent and service reports what it is doing through log().
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(50);

const history = [];

/**
 * @param {string} agent   e.g. "RequirementsAgent", "LLM", "Router"
 * @param {string} action  short label, e.g. "call", "retry", "fallback"
 * @param {string} detail  human-readable sentence
 * @param {'info'|'warn'|'error'|'human'|'success'} level
 *        'human' = waiting on a person (shown highlighted in the UI)
 */
export function log(agent, action, detail, level = 'info', data = undefined) {
  const evt = { ts: new Date().toISOString(), agent, action, detail, level, data };
  history.push(evt);
  if (history.length > 2000) history.shift();
  bus.emit('event', evt);
  if (process.env.LOG_TO_CONSOLE !== '0') {
    const tag = { info: ' ', warn: '!', error: 'x', human: '?', success: '✓' }[level] || ' ';
    console.log(`[${tag}] ${agent.padEnd(18)} ${action.padEnd(10)} ${detail}`);
  }
  return evt;
}

export const getHistory = () => [...history];

/** Start a fresh timeline (new RFP in the UI). */
export function clearHistory() {
  history.length = 0;
  bus.emit('cleared');
}

/** Restore a saved timeline (server restart). */
export function loadHistory(list = []) {
  history.length = 0;
  history.push(...list.slice(-2000));
}
