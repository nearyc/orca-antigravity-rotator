import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOrca } from '../clients/orca-cli.mjs';
import { cleanText } from './switch-history.mjs';

const MINUTE_MS = 60_000;
const LIST_CONCURRENCY = 4;
const DISPATCHED_IDS_LIMIT = 100;
const HIGH_TIERS = new Set(['SPRINT', 'SOFT_SPRINT', 'FULL', 'BALANCED']);

export const DISPATCH_STORAGE_KEY = 'rotator-policy-dispatch-state';

export const DEFAULT_DISPATCH_CONFIG = Object.freeze({
  pushEnabled: false,
  mainBotName: '',
  mainChatId: '',
  auxAutoWake: false,
  auxBotName: '',
  auxChatId: '',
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

export function isSubstantialTransition(prevTier, tier) {
  if (!prevTier || !tier || prevTier === tier) return false;
  if (tier === 'EMERGENCY' || prevTier === 'EMERGENCY') return true;
  if (tier === 'SPRINT' || tier === 'SOFT_SPRINT') return true;
  if (HIGH_TIERS.has(prevTier) && tier === 'CONSERVATIVE') return true;
  if (prevTier === 'CONSERVATIVE' && HIGH_TIERS.has(tier)) return true;
  return false;
}

export function formatMainPushBody({ prevTier, tier, slots, reason }) {
  const astra = Number.isFinite(slots?.astra) ? slots.astra : 0;
  const helium = Number.isFinite(slots?.helium) ? slots.helium : 0;
  const web = Number.isFinite(slots?.webNeon) ? slots.webNeon : 0;
  return [
    `[号池策略] ${prevTier}→${tier}｜建议并发 Astra ${astra} / Helium ${helium} / Web ${web}`,
    `依据：${singleLine(reason || '号池容量变化')}`,
    '详情请拉 rotator_policy（本提醒静默同步，无需回复）',
  ].join('\n');
}

function formatAuxWakeBody({ events, reason, controlPort }) {
  const endpoint = Number.isFinite(controlPort) && controlPort > 0
    ? `POST http://127.0.0.1:${controlPort}/intel`
    : 'MCP rotator_intel_report';
  const lines = [
    `触发原因：${singleLine(reason || '重置情报复核')}`,
    '',
    '任务约束（严格遵守）：',
    '1. 只做情报核验与语境判断（可查网核对官方口径），严禁改代码或打扰主会话。',
    `2. 完成后调用 ${endpoint}（或 MCP 工具 rotator_intel_report）提交结构化判定并静默结束。`,
    '3. 上报字段：{ provider, level: "L0"|"L1"|"L2"|"L3", confidence: 0..100, mode: "sprint"|"soft_sprint"|"cooldown"|"none", windowEndAt?, ttlHours?, summary, sourceUrl?, eventId? }。',
  ];
  if (Array.isArray(events) && events.length > 0) {
    lines.push('', '待核验事件：');
    for (const ev of events.slice(0, 5)) {
      const urlNote = ev.url ? ` (${ev.url})` : '';
      lines.push(`- [${ev.provider}] eventId=${ev.eventId} | kind=${ev.kind} | ${singleLine(ev.title || ev.summary, 120)}${urlNote}`);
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
} = {}) {
  let state = {
    dateKey: localDateKey(now()),
    todayPushCount: 0,
    emergencyBypassUsedToday: false,
    lastPushAt: null,
    lastPushTier: null,
    lastPushByTier: {},
    lastPushSummary: null,
    todayAuxWakeCount: 0,
    lastAuxWakeAt: null,
    lastAuxStatus: null,
    completedSweepSlots: [],
    dispatchedEventIds: [],
  };

  function ensureToday(at = now()) {
    const key = localDateKey(at);
    if (state.dateKey !== key) {
      state.dateKey = key;
      state.todayPushCount = 0;
      state.emergencyBypassUsedToday = false;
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
        emergencyBypassUsedToday: Boolean(saved.emergencyBypassUsedToday),
        lastPushAt: Number.isFinite(saved.lastPushAt) ? saved.lastPushAt : null,
        lastPushTier: typeof saved.lastPushTier === 'string' ? saved.lastPushTier : null,
        lastPushByTier: saved.lastPushByTier && typeof saved.lastPushByTier === 'object' ? { ...saved.lastPushByTier } : {},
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

  async function listOrcaBotsAndChats() {
    const checkedAt = now();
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
            .map((c) => ({
              id: c.id,
              title: cleanText(c.title || '') || (c.home ? 'Home' : c.id),
              home: Boolean(c.home),
              lastActivityAt: Number.isFinite(c.lastActivityAt) ? c.lastActivityAt : null,
            }));
        } catch {
          chats = [];
        }
        return {
          id: cleanText(bot?.id || '') || name,
          name,
          agent: cleanText(bot?.agent || '') || 'unknown',
          paused: Boolean(bot?.paused),
          chats,
        };
      });
      return {
        ok: true,
        checkedAt,
        bots: bots.filter(Boolean),
      };
    } catch (err) {
      return {
        ok: false,
        checkedAt,
        bots: [],
        error: cleanText(err?.message || '无法读取 Orca Bot 列表'),
      };
    }
  }

  async function pushToMainSession({ prevTier, tier, slots, reason, manual = false } = {}) {
    await ready;
    const at = now();
    ensureToday(at);
    const cfg = { ...DEFAULT_DISPATCH_CONFIG, ...(getConfig() || {}) };
    const mainBotName = cleanText(cfg.mainBotName);
    const mainChatId = cleanText(cfg.mainChatId);

    if (!mainBotName) return { sent: false, skipped: 'no_main_bot' };

    if (!manual) {
      if (!cfg.pushEnabled) return { sent: false, skipped: 'push_disabled' };
      if (!isSubstantialTransition(prevTier, tier)) return { sent: false, skipped: 'non_substantial_transition' };

      const cooldownMs = Math.max(1, Number(cfg.pushCooldownMinutes) || 45) * MINUTE_MS;
      const lastForTier = state.lastPushByTier?.[tier];
      if (Number.isFinite(lastForTier) && at - lastForTier < cooldownMs) {
        return { sent: false, skipped: 'cooldown' };
      }

      const maxDaily = Math.max(1, Number(cfg.maxDailyPushes) || 3);
      const isEmergencyBypass = tier === 'EMERGENCY' && !state.emergencyBypassUsedToday;
      if (state.todayPushCount >= maxDaily && !isEmergencyBypass) {
        return { sent: false, skipped: 'daily_cap' };
      }
    }

    const body = formatMainPushBody({
      prevTier: prevTier || tier,
      tier,
      slots,
      reason: manual ? (reason || '手动连通性测试推送') : reason,
    });
    const subject = `[号池策略] ${prevTier || tier}→${tier}`;
    const args = [
      'orchestration',
      'send',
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
      tmpFile = writeTempBodyFile('rotator-main-push', body);
      args[args.length - 2] = tmpFile;
      await execOrca(args);

      if (!manual) {
        const maxDaily = Math.max(1, Number(cfg.maxDailyPushes) || 3);
        const isEmergencyBypass = tier === 'EMERGENCY' && !state.emergencyBypassUsedToday && state.todayPushCount >= maxDaily;
        if (isEmergencyBypass) state.emergencyBypassUsedToday = true;
        state.todayPushCount += 1;
        state.lastPushByTier = { ...state.lastPushByTier, [tier]: at };
      }
      state.lastPushAt = at;
      state.lastPushTier = cleanText(tier || '') || null;
      state.lastPushSummary = body.split('\n')[0];
      await persist();
      onLog(`已推送主会话：${subject}`);
      return { sent: true, subject, body, manual };
    } catch (err) {
      const error = cleanText(err?.message || '推送主会话失败');
      onLog(`推送主会话失败：${error}`);
      return { sent: false, error };
    } finally {
      removeTempFile(tmpFile);
    }
  }

  async function wakeAuxSession({ events = [], reason = '情报核验', controlPort = null, manual = false } = {}) {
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

    const body = formatAuxWakeBody({ events: filteredEvents, reason, controlPort });
    const subject = `[号池情报研判] ${singleLine(reason || '例行核验', 40)}`;
    const args = [
      'orchestration',
      'send',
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

  async function maybeRunScheduledAuxSweep({ controlPort = null, at = now() } = {}) {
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
      emergencyBypassUsedToday: state.emergencyBypassUsedToday,
      lastPushAt: state.lastPushAt,
      lastPushTier: state.lastPushTier,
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
    pushToMainSession,
    wakeAuxSession,
    maybeRunScheduledAuxSweep,
    stats,
  };
}
