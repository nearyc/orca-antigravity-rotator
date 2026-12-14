import { runOrca } from '../clients/orca-cli.mjs';
import { cleanText } from './switch-history.mjs';

export const CONTINUE_PROMPT = 'Continue where you left off. Retry with the same models you were using, including for subagents.';
export const AUTO_CONTINUE_WINDOW_MS = 30 * 60_000;
export const AUTO_CONTINUE_MAX_CANDIDATES = 12;
const MAX_LEDGER_SIZE = 200;

const LIMIT_ERROR_RE = /usage\s*limit|rate\s*limit|rate_limit|quota|too\s*many\s*requests|\b429\b|out\s*of\s*credits|insufficient_quota|couldn't\s*finish\s*this\s*response|hit\s*your\s*limit|limit\s*reached|额度|限流|配额/i;

export function isRateLimitPausedTurn(readResult, listItem = null) {
  const state = cleanText(readResult?.state ?? listItem?.state).toLowerCase();
  if (state && state !== 'done') return false;

  const entries = Array.isArray(readResult?.entries) ? readResult.entries : [];
  const tail = entries.slice(-2);
  for (let i = tail.length - 1; i >= 0; i--) {
    const entry = tail[i];
    if (!entry || typeof entry !== 'object') continue;
    const text = cleanText(entry.text || entry.message || entry.error);
    if (entry.kind === 'error' && text) return true;
    if (text && LIMIT_ERROR_RE.test(text)) return true;
  }

  const lastMsg = cleanText(listItem?.lastAssistantMessage);
  return Boolean(lastMsg && LIMIT_ERROR_RE.test(lastMsg));
}

export function createAutoContinueRunner({
  agent,
  run = runOrca,
  now = Date.now,
  log = () => {},
  onResumed = null,
  staggerMs = 200,
} = {}) {
  const sentTurns = new Map();
  let running = null;

  function remember(key, at) {
    sentTurns.set(key, at);
    if (sentTurns.size <= MAX_LEDGER_SIZE) return;
    const oldest = sentTurns.keys().next().value;
    if (oldest !== undefined) sentTurns.delete(oldest);
  }

  async function trigger({ reason = 'switch', force = false } = {}) {
    if (running) return running;
    running = (async () => {
      const at = now();
      let listRes;
      try {
        listRes = await run(['agent', 'list', '--json']);
      } catch {
        return { checked: 0, resumed: 0, errors: 0, resumedSessions: [] };
      }

      const allAgents = Array.isArray(listRes?.agents) ? listRes.agents : [];
      const cutoff = at - AUTO_CONTINUE_WINDOW_MS;
      const candidates = allAgents
        .filter((item) =>
          item &&
          typeof item.orcaSessionId === 'string' &&
          item.kind === 'chat' &&
          item.agent === agent &&
          item.state === 'done' &&
          Number.isFinite(item.updatedAt) &&
          item.updatedAt >= cutoff,
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, AUTO_CONTINUE_MAX_CANDIDATES);

      let checked = 0;
      let resumed = 0;
      let errors = 0;
      const resumedSessions = [];

      for (const item of candidates) {
        const turnKey = `${item.orcaSessionId}:${item.updatedAt}`;
        if (!force && sentTurns.has(turnKey)) continue;
        checked += 1;

        let readRes;
        try {
          readRes = await run(['agent', 'read', item.orcaSessionId, '--limit', '4', '--json']);
        } catch {
          errors += 1;
          continue;
        }
        if (!isRateLimitPausedTurn(readRes, item)) continue;

        try {
          await run(['agent', 'send', item.orcaSessionId, CONTINUE_PROMPT, '--json']);
          remember(turnKey, now());
          resumed += 1;
          resumedSessions.push({
            id: item.orcaSessionId,
            title: cleanText(item.title) || item.orcaSessionId.slice(0, 12),
          });
          if (staggerMs > 0 && candidates.length > 1) {
            await new Promise((resolve) => setTimeout(resolve, staggerMs));
          }
        } catch {
          errors += 1;
        }
      }

      if (resumed > 0) {
        log(`已在${reason}后自动继续 ${resumed} 个因额度/限流暂停的 ${agent} 会话。`);
        try {
          onResumed?.({ reason, resumed, sessions: resumedSessions });
        } catch { /* Non-fatal. */ }
      }
      return { checked, resumed, errors, resumedSessions };
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return { trigger };
}
