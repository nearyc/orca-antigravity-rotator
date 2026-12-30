import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOrca } from '../clients/orca-cli.mjs';
import { cleanText } from './switch-history.mjs';

const MINUTE_MS = 60_000;
const LIST_CONCURRENCY = 4;
const LIST_CACHE_TTL_MS = 60_000;
const DISPATCHED_IDS_LIMIT = 100;

export const DISPATCH_STORAGE_KEY = 'rotator-policy-dispatch-state';

export const DEFAULT_DISPATCH_CONFIG = Object.freeze({
  pushEnabled: false,
  mainBotName: '',
  mainChatId: '',
  auxAutoWake: false,
  auxBotName: '',
  auxChatId: 'new',
  auxDailySweepCount: 1,
  pushCooldownMinutes: 45,
  maxDailyPushes: 3,
});

function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function singleLine(text, maxLen = 140) {
  const cleaned = cleanText(String(text ?? '')).replace(/\s+/g, ' ');
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function unwrapOrcaResult(raw) {
  if (raw && typeof raw === 'object' && 'ok' in raw && 'result' in raw) {
    if (raw.ok !== true) throw new Error(raw.error?.message || 'Orca command rejected');
    return raw.result;
  }
  return raw;
}

async function runWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatSlot(value) {
  return value === null || value === undefined ? '—' : String(value);
}

export function formatAlertPushBody({ headline, factsLine }) {
  return [
    `[号池监控] ${singleLine(headline || '号池状态变动', 120)}`,
    `现状：${singleLine(factsLine || '请调用 rotator_monitor 查看明细', 160)}`,
    '请调用 rotator_monitor 获取明细并自行调整模式（本提醒静默同步，无需回复）',
  ].join('\n');
}

export function formatManualOverridePushBody({ prev, next, reason, updatedBy }) {
  return [
    `变更：Astra ${formatSlot(prev?.astra)}→${formatSlot(next?.astra)} · Helium ${formatSlot(prev?.helium)}→${formatSlot(next?.helium)} · Neon ${formatSlot(prev?.neon)}→${formatSlot(next?.neon)} · Web ${formatSlot(prev?.webNeon)}→${formatSlot(next?.webNeon)}`,
    `操作：${singleLine(updatedBy || '手动覆盖', 60)}`,
    `备注：${singleLine(reason || '手动调整软推荐并发', 160)}`,
    '囊括 Bot 与 worker（子代理不计入）；仅为软推荐非卡死上限，请据此调整后续调度并回写策略记录。',
  ].join('\n');
}

function formatLocalStamp(tsMs) {
  if (!Number.isFinite(tsMs)) return '未知时间';
  const d = new Date(tsMs);
  const pad2 = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const tz = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())} (UTC${tz})`;
}

export function formatAuxWakeBody({ events, baselineEvents, reason, controlPort, nowMs = Date.now() }) {
  const endpoint = Number.isFinite(controlPort) && controlPort > 0
    ? `POST http://127.0.0.1:${controlPort}/intel`
    : 'MCP rotator_intel_report';
  const lines = [
    `当前本地时间：${formatLocalStamp(nowMs)}`,
    `触发原因：${singleLine(reason || '重置情报复核')}`,
    '',
    '任务约束（严格遵守）：',
    '1. 必须先阅读下方「当前三源最新一手底稿」并结合当前时间判断，再搜网核查是否有比最新底稿更晚的官方动态；严禁拿早于底稿时间的旧闻推翻更新的一手原帖。',
    '2. 只做只读情报核验与语境判断，严禁改代码或直接打扰主会话。',
    `3. 完成后调用 ${endpoint}（或 MCP 工具 rotator_intel_report）提交结构化判定并静默结束。`,
    '4. 上报字段：{ provider, level: "L0"|"L1"|"L2"|"L3", confidence: 0..100, mode: "sprint"|"soft_sprint"|"cooldown"|"none", basedOnEventAt?, windowEndAt?, ttlHours?, summary, sourceUrl?, eventId? }（建议传入 basedOnEventAt 为所依据原帖的 ISO 时间戳）。',
  ];
  if (Array.isArray(baselineEvents) && baselineEvents.length > 0) {
    lines.push('', '当前三源最新一手底稿（按时间降序，勿用更早旧闻覆盖）：');
    for (const ev of baselineEvents.slice(0, 6)) {
      const when = Number.isFinite(ev?.at) ? formatLocalStamp(ev.at) : '未知时间';
      const urlNote = ev?.url ? ` (${ev.url})` : '';
      lines.push(`- [${ev.provider}] ${when} | ${ev.level || 'L1'}/${ev.kind || 'event'} | eventId=${ev.eventId} | ${singleLine(ev.title || ev.summary, 110)}${urlNote}`);
      if (ev.summary && ev.summary !== ev.title) {
        lines.push(`  摘要：${singleLine(ev.summary, 180)}`);
      }
    }
  }
  if (Array.isArray(events) && events.length > 0) {
    lines.push('', '待重点复核线索：');
    for (const ev of events.slice(0, 5)) {
      const when = Number.isFinite(ev?.at) ? formatLocalStamp(ev.at) : '未知时间';
      const urlNote = ev.url ? ` (${ev.url})` : '';
      lines.push(`- [${ev.provider}] ${when} | eventId=${ev.eventId} | kind=${ev.kind} | ${singleLine(ev.title || ev.summary, 120)}${urlNote}`);
      if (ev.summary && ev.summary !== ev.title) {
        lines.push(`  摘要：${singleLine(ev.summary, 180)}`);
      }
    }
  }
  return lines.join('\n');
}

function writeTempBodyFile(prefix, content) {
  const filePath = join(tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}.txt`);
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function removeTempFile(filePath) {
  if (!filePath) return;
  try { unlinkSync(filePath); } catch { /* Best-effort cleanup. */ }
}

export function createSessionDispatcher({
  storage,
  execOrca = runOrca,
  now = Date.now,
  getConfig = () => DEFAULT_DISPATCH_CONFIG,
  onLog = () => {},
  listCacheTtlMs = LIST_CACHE_TTL_MS,
} = {}) {
  let state = {
    dateKey: localDateKey(now()),
    todayPushCount: 0,
    criticalBypassUsedToday: false,
    lastPushAt: null,
    lastPushEvent: null,
    lastPushByEvent: {},
    lastPushSummary: null,
    todayAuxWakeCount: 0,
    lastAuxWakeAt: null,
    lastAuxStatus: null,
    completedSweepSlots: [],
    dispatchedEventIds: [],
  };

  let cachedList = null;
  let cachedListAt = null;

  function ensureToday(at = now()) {
    const key = localDateKey(at);
    if (state.dateKey !== key) {
      state.dateKey = key;
      state.todayPushCount = 0;
      state.criticalBypassUsedToday = false;
      state.todayAuxWakeCount = 0;
      state.completedSweepSlots = [];
    }
  }

  function persist() {
    return Promise.resolve()
      .then(() => storage?.set?.(DISPATCH_STORAGE_KEY, {
        ...state,
        dispatchedEventIds: state.dispatchedEventIds.slice(-DISPATCHED_IDS_LIMIT),
      }))
      .catch(() => {});
  }

  const ready = Promise.resolve()
    .then(() => storage?.get?.(DISPATCH_STORAGE_KEY))
    .then((saved) => {
      if (!saved || typeof saved !== 'object') return;
      state = {
        dateKey: typeof saved.dateKey === 'string' ? saved.dateKey : localDateKey(now()),
        todayPushCount: Number.isFinite(saved.todayPushCount) ? Math.max(0, Math.floor(saved.todayPushCount)) : 0,
        criticalBypassUsedToday: Boolean(saved.criticalBypassUsedToday ?? saved.emergencyBypassUsedToday),
        lastPushAt: Number.isFinite(saved.lastPushAt) ? saved.lastPushAt : null,
        lastPushEvent: typeof saved.lastPushEvent === 'string'
          ? saved.lastPushEvent
          : (typeof saved.lastPushTier === 'string' ? saved.lastPushTier : null),
        lastPushByEvent: saved.lastPushByEvent && typeof saved.lastPushByEvent === 'object'
          ? { ...saved.lastPushByEvent }
          : (saved.lastPushByTier && typeof saved.lastPushByTier === 'object' ? { ...saved.lastPushByTier } : {}),
        lastPushSummary: typeof saved.lastPushSummary === 'string' ? saved.lastPushSummary : null,
        todayAuxWakeCount: Number.isFinite(saved.todayAuxWakeCount) ? Math.max(0, Math.floor(saved.todayAuxWakeCount)) : 0,
        lastAuxWakeAt: Number.isFinite(saved.lastAuxWakeAt) ? saved.lastAuxWakeAt : null,
        lastAuxStatus: typeof saved.lastAuxStatus === 'string' ? saved.lastAuxStatus : null,
        completedSweepSlots: Array.isArray(saved.completedSweepSlots) ? saved.completedSweepSlots.slice(-10) : [],
        dispatchedEventIds: Array.isArray(saved.dispatchedEventIds)
          ? saved.dispatchedEventIds.filter((x) => typeof x === 'string' && x).slice(-DISPATCHED_IDS_LIMIT)
          : [],
      };
      ensureToday(now());
    })
    .catch(() => {});

  async function listOrcaBotsAndChats({ force = false } = {}) {
    const at = now();
    if (!force && cachedList && cachedListAt !== null && (at - cachedListAt) < listCacheTtlMs) {
      return cachedList;
    }

    try {
      const listRes = unwrapOrcaResult(await execOrca(['bot', 'list', '--json']));
      const rawBots = Array.isArray(listRes?.bots) ? listRes.bots : [];
      const bots = await runWithConcurrency(rawBots, LIST_CONCURRENCY, async (bot) => {
        const name = cleanText(bot?.name || '');
        if (!name) return null;
        let chats = [];
        try {
          const chatsRes = unwrapOrcaResult(await execOrca(['bot', 'chats', '--bot', name, '--json']));
          const rawChats = Array.isArray(chatsRes?.chats) ? chatsRes.chats : [];
          chats = rawChats
            .filter((c) => c && !c.closed && typeof c.id === 'string' && c.id)
            .map((c) => {
              const isOwnerHome = c.homeOf === 'owner' || (c.homeOf === undefined && Boolean(c.home));
              return {
                id: c.id,
                title: cleanText(c.title || '') || (isOwnerHome ? 'Home' : c.id),
                home: isOwnerHome,
                lastActivityAt: Number.isFinite(c.lastActivityAt) ? c.lastActivityAt : null,
              };
            })
            .sort((a, b) => Number(b.home) - Number(a.home) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
        } catch {
          chats = [];
        }
        const latestActivityAt = chats.reduce((max, c) => Math.max(max, c.lastActivityAt ?? 0), 0);
        return {
          id: cleanText(bot?.id || '') || name,
          name,
          agent: cleanText(bot?.agent || '') || 'unknown',
          paused: Boolean(bot?.paused),
          chats,
          _latestActivityAt: latestActivityAt,
        };
      });

      const sortedBots = bots
        .filter(Boolean)
        .sort((a, b) => b._latestActivityAt - a._latestActivityAt)
        .map(({ _latestActivityAt, ...rest }) => rest);

      const result = {
        ok: true,
        checkedAt: at,
        bots: sortedBots,
      };
      cachedList = result;
      cachedListAt = at;
      return result;
    } catch (err) {
      return {
        ok: false,
        checkedAt: at,
        bots: [],
        error: cleanText(err?.message || '无法读取 Orca Bot 列表'),
      };
    }
  }

  async function sendToMain({ subject, body, prefix = 'rotator-main-push' }) {
    const cfg = { ...DEFAULT_DISPATCH_CONFIG, ...(getConfig() || {}) };
    const mainBotName = cleanText(cfg.mainBotName);
    const mainChatId = cleanText(cfg.mainChatId);
    if (!mainBotName) {
      return { sent: false, skipped: 'no_main_bot', error: '未绑定主会话 Bot，请先在设置中绑定' };
    }
    const args = [
      'orchestration',
      'send',
      '--from',
      'plugin:nearyc.antigravity-rotator',
      '--to',
      `bot:${mainBotName}`,
      ...(mainChatId ? ['--chat', mainChatId] : []),
      '--type',
      'handoff',
      '--subject',
      subject,
      '--body-file',
      '',
      '--json',
    ];
    let tmpFile = null;
    try {
      tmpFile = writeTempBodyFile(prefix, body);
      args[args.length - 2] = tmpFile;
      await execOrca(args);
      return { sent: true, subject, body };
    } catch (err) {
      return { sent: false, error: cleanText(err?.message || '推送主会话失败') };
    } finally {
      removeTempFile(tmpFile);
    }
  }

  async function pushAlertToMainSession({ eventKey = 'status_alert', severity = 'info', headline, factsLine, manual = false } = {}) {
    await ready;
    const at = now();
    ensureToday(at);
    const cfg = { ...DEFAULT_DISPATCH_CONFIG, ...(getConfig() || {}) };
    const mainBotName = cleanText(cfg.mainBotName);
    if (!mainBotName) return { sent: false, skipped: 'no_main_bot' };

    const normalizedKey = cleanText(eventKey || '') || 'status_alert';
    const isCritical = severity === 'critical';

    if (!manual) {
      if (!cfg.pushEnabled) return { sent: false, skipped: 'push_disabled' };

      const cooldownMs = Math.max(1, Number(cfg.pushCooldownMinutes) || 45) * MINUTE_MS;
      const lastForEvent = state.lastPushByEvent?.[normalizedKey];
      if (Number.isFinite(lastForEvent) && at - lastForEvent < cooldownMs) {
        return { sent: false, skipped: 'cooldown' };
      }

      const maxDaily = Math.max(1, Number(cfg.maxDailyPushes) || 3);
      const canCriticalBypass = isCritical && !state.criticalBypassUsedToday;
      if (state.todayPushCount >= maxDaily && !canCriticalBypass) {
        return { sent: false, skipped: 'daily_cap' };
      }
    }

    const body = formatAlertPushBody({
      headline: manual ? (headline || '手动连通性测试推送') : headline,
      factsLine,
    });
    const subject = `[号池监控] ${singleLine(headline || normalizedKey, 48)}`;
    const res = await sendToMain({ subject, body, prefix: 'rotator-main-push' });
    if (!res.sent) {
      onLog(`推送主会话失败：${res.error}`);
      return res;
    }

    if (!manual) {
      const maxDaily = Math.max(1, Number(cfg.maxDailyPushes) || 3);
      if (isCritical && !state.criticalBypassUsedToday && state.todayPushCount >= maxDaily) {
        state.criticalBypassUsedToday = true;
      }
      state.todayPushCount += 1;
      state.lastPushByEvent = { ...state.lastPushByEvent, [normalizedKey]: at };
    }
    state.lastPushAt = at;
    state.lastPushEvent = normalizedKey;
    state.lastPushSummary = body.split('\n')[0];
    await persist();
    onLog(`已推送主会话：${subject}`);
    return { sent: true, subject, body, eventKey: normalizedKey, manual };
  }

  async function pushManualOverrideToMainSession({ prev, next, reason, updatedBy } = {}) {
    await ready;
    const at = now();
    ensureToday(at);
    const subject = `[号池推荐手动覆盖] Astra ${formatSlot(next?.astra)} / Helium ${formatSlot(next?.helium)} / Neon ${formatSlot(next?.neon)} / Web ${formatSlot(next?.webNeon)}`;
    const body = formatManualOverridePushBody({ prev, next, reason, updatedBy });
    // Bypass pushEnabled, cooldown, and daily cap unconditionally for manual owner overrides.
    const res = await sendToMain({ subject, body, prefix: 'rotator-rec-override' });
    if (!res.sent) {
      if (res.error) onLog(`手动推荐覆盖直推失败：${res.error}`);
      return res;
    }
    state.lastPushAt = at;
    state.lastPushEvent = 'manual_recommendation_override';
    state.lastPushSummary = subject;
    await persist();
    onLog(`已直推手动推荐覆盖至主会话：${subject}`);
    return { sent: true, subject, body };
  }

  async function wakeAuxSession({ events = [], baselineEvents = [], reason = '情报核验', controlPort = null, manual = false } = {}) {
    await ready;
    const at = now();
    ensureToday(at);
    const cfg = { ...DEFAULT_DISPATCH_CONFIG, ...(getConfig() || {}) };
    const auxBotName = cleanText(cfg.auxBotName);
    const auxChatId = cleanText(cfg.auxChatId) || 'new';

    if (!auxBotName) return { sent: false, skipped: 'no_aux_bot' };
    if (!manual && !cfg.auxAutoWake) return { sent: false, skipped: 'aux_auto_wake_disabled' };

    const filteredEvents = manual
      ? events
      : events.filter((ev) => ev?.eventId && !state.dispatchedEventIds.includes(ev.eventId));
    if (!manual && events.length > 0 && filteredEvents.length === 0) {
      return { sent: false, skipped: 'already_dispatched' };
    }

    const body = formatAuxWakeBody({ events: filteredEvents, baselineEvents, reason, controlPort, nowMs: at });
    const subject = `[号池情报研判] ${singleLine(reason || '例行核验', 40)}`;
    const args = [
      'orchestration',
      'send',
      '--from',
      'plugin:nearyc.antigravity-rotator',
      '--to',
      `bot:${auxBotName}`,
      '--chat',
      auxChatId,
      '--type',
      'handoff',
      '--subject',
      subject,
      '--body-file',
      '',
      '--json',
    ];
    let tmpFile = null;
    try {
      tmpFile = writeTempBodyFile('rotator-aux-wake', body);
      args[args.length - 2] = tmpFile;
      await execOrca(args);

      const newIds = filteredEvents.map((ev) => cleanText(ev?.eventId)).filter(Boolean);
      if (newIds.length) {
        state.dispatchedEventIds = [...new Set([...state.dispatchedEventIds, ...newIds])].slice(-DISPATCHED_IDS_LIMIT);
      }
      state.todayAuxWakeCount += 1;
      state.lastAuxWakeAt = at;
      state.lastAuxStatus = manual ? '已手动派发' : '已自动派发';
      await persist();
      onLog(`已唤醒辅会话研判：${subject}`);
      return { sent: true, subject, eventIds: newIds, manual };
    } catch (err) {
      const error = cleanText(err?.message || '唤醒辅会话失败');
      state.lastAuxStatus = `失败: ${error.slice(0, 36)}`;
      await persist();
      onLog(`唤醒辅会话失败：${error}`);
      return { sent: false, error };
    } finally {
      removeTempFile(tmpFile);
    }
  }

  async function maybeRunScheduledAuxSweep({ controlPort = null, baselineEvents = [], at = now() } = {}) {
    await ready;
    ensureToday(at);
    const cfg = { ...DEFAULT_DISPATCH_CONFIG, ...(getConfig() || {}) };
    const sweepCount = Math.max(0, Math.min(2, Math.floor(Number(cfg.auxDailySweepCount) || 0)));
    if (!cfg.auxAutoWake || !cleanText(cfg.auxBotName) || sweepCount === 0) {
      return { sent: false, skipped: 'sweep_disabled' };
    }
    const hour = new Date(at).getHours();
    const targetSlots = sweepCount === 1 ? [9] : [9, 21];
    const dueSlot = targetSlots.find((h) => {
      const slotKey = `${state.dateKey}:${String(h).padStart(2, '0')}`;
      return hour >= h && !state.completedSweepSlots.includes(slotKey);
    });
    if (dueSlot === undefined) return { sent: false, skipped: 'not_due' };
    const slotKey = `${state.dateKey}:${String(dueSlot).padStart(2, '0')}`;
    const res = await wakeAuxSession({
      events: [],
      baselineEvents,
      reason: `每日定时情报巡检（${String(dueSlot).padStart(2, '0')}:00）`,
      controlPort,
      manual: false,
    });
    if (res.sent) {
      state.completedSweepSlots = [...state.completedSweepSlots, slotKey].slice(-10);
      await persist();
    }
    return res;
  }

  function stats() {
    ensureToday(now());
    const cfg = { ...DEFAULT_DISPATCH_CONFIG, ...(getConfig() || {}) };
    return {
      dateKey: state.dateKey,
      todayPushCount: state.todayPushCount,
      maxDailyPushes: Math.max(1, Number(cfg.maxDailyPushes) || 3),
      criticalBypassUsedToday: state.criticalBypassUsedToday,
      lastPushAt: state.lastPushAt,
      lastPushEvent: state.lastPushEvent,
      lastPushSummary: state.lastPushSummary,
      todayAuxWakeCount: state.todayAuxWakeCount,
      lastAuxWakeAt: state.lastAuxWakeAt,
      lastAuxStatus: state.lastAuxStatus,
      dispatchedEventCount: state.dispatchedEventIds.length,
    };
  }

  return {
    ready,
    listOrcaBotsAndChats,
    pushAlertToMainSession,
    pushManualOverrideToMainSession,
    wakeAuxSession,
    maybeRunScheduledAuxSweep,
    stats,
  };
}
