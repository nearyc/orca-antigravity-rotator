import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanText } from './switch-history.mjs';

const MINUTE_MS = 60_000;
const LOGS_LIMIT = 50;

export const POLICY_TIERS = Object.freeze([
  'SPRINT',
  'SOFT_SPRINT',
  'FULL',
  'BALANCED',
  'CONSERVATIVE',
  'EMERGENCY',
]);

export const DEFAULT_BASE_SLOTS = Object.freeze({
  SPRINT: Object.freeze({ astra: 4, helium: 5, webNeon: 2 }),
  SOFT_SPRINT: Object.freeze({ astra: 3, helium: 4, webNeon: 2 }),
  FULL: Object.freeze({ astra: 3, helium: 4, webNeon: 2 }),
  BALANCED: Object.freeze({ astra: 2, helium: 3, webNeon: 1 }),
  CONSERVATIVE: Object.freeze({ astra: 1, helium: 2, webNeon: 1 }),
  EMERGENCY: Object.freeze({ astra: 0, helium: 1, webNeon: 1 }),
});

export const TIER_LABELS = Object.freeze({
  SPRINT: '全速冲刺',
  SOFT_SPRINT: '温和冲刺',
  FULL: '全速推进',
  BALANCED: '均衡并发',
  CONSERVATIVE: '保守收紧',
  EMERGENCY: '紧急熔断',
});

export const DEFAULT_POLICY_CONFIG = Object.freeze({
  enabled: true,
  pollMinutes: 15,
  intelPollMinutes: 15,
  minDwellMinutes: 10,
  staleMinutes: 10,
  pushEnabled: false,
  mainBotName: '',
  mainChatId: '',
  auxAutoWake: false,
  auxBotName: '',
  auxChatId: 'new',
  auxDailySweepCount: 1,
  pushCooldownMinutes: 45,
  maxDailyPushes: 3,
  baseSlots: DEFAULT_BASE_SLOTS,
});

export const DEFAULT_POLICY_SNAPSHOT_PATH = join(
  homedir(),
  '.config',
  'orca-agy-rotator',
  'policy-snapshot.json',
);

export const POLICY_CONFIG_STORAGE_KEY = 'rotator-policy-config';
export const POLICY_STATE_STORAGE_KEY = 'rotator-policy-state';
export const POLICY_LOGS_STORAGE_KEY = 'rotator-policy-logs';

const QUARANTINED_IQ_STATUSES = new Set(['degraded', 'retesting', 'quarantined', 'reviving']);
const DEFAULT_BAD_TAGS = ['隔离3天', '弱智'];
const PLATFORM_SLOT_KEYS = Object.freeze({
  codex: ['astra'],
  antigravity: ['helium', 'webNeon'],
});
const PLATFORM_LABELS = Object.freeze({
  codex: 'Codex',
  antigravity: 'Antigravity',
});

function clampInt(value, min, max, fallback) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function cloneBaseSlots(source) {
  const out = {};
  for (const tier of POLICY_TIERS) {
    const def = DEFAULT_BASE_SLOTS[tier];
    const row = source?.[tier] && typeof source[tier] === 'object' ? source[tier] : {};
    out[tier] = {
      astra: clampInt(row.astra, 0, 12, def.astra),
      helium: clampInt(row.helium, 0, 12, def.helium),
      webNeon: clampInt(row.webNeon, 0, 12, def.webNeon),
    };
  }
  return out;
}

export function sanitizePolicyConfig(input, prev = DEFAULT_POLICY_CONFIG) {
  const base = {
    ...DEFAULT_POLICY_CONFIG,
    ...(prev && typeof prev === 'object' ? prev : {}),
    baseSlots: cloneBaseSlots(prev?.baseSlots ?? DEFAULT_BASE_SLOTS),
  };
  if (!input || typeof input !== 'object') return base;
  const next = { ...base };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  const rawPoll = input.intelPollMinutes !== undefined ? input.intelPollMinutes : input.pollMinutes;
  if (rawPoll !== undefined) {
    const clampedPoll = clampInt(rawPoll, 5, 240, next.pollMinutes);
    next.pollMinutes = clampedPoll;
    next.intelPollMinutes = clampedPoll;
  } else {
    next.intelPollMinutes = next.pollMinutes;
  }
  if (input.minDwellMinutes !== undefined) next.minDwellMinutes = clampInt(input.minDwellMinutes, 0, 120, next.minDwellMinutes);
  if (input.staleMinutes !== undefined) next.staleMinutes = clampInt(input.staleMinutes, 2, 120, next.staleMinutes);
  if (typeof input.pushEnabled === 'boolean') next.pushEnabled = input.pushEnabled;
  if (typeof input.mainBotName === 'string') next.mainBotName = cleanText(input.mainBotName).slice(0, 120);
  if (typeof input.mainChatId === 'string') next.mainChatId = cleanText(input.mainChatId).slice(0, 120);
  if (typeof input.auxAutoWake === 'boolean') next.auxAutoWake = input.auxAutoWake;
  if (typeof input.auxBotName === 'string') next.auxBotName = cleanText(input.auxBotName).slice(0, 120);
  if (typeof input.auxChatId === 'string') next.auxChatId = cleanText(input.auxChatId).slice(0, 120);
  if (input.auxDailySweepCount !== undefined) {
    next.auxDailySweepCount = clampInt(input.auxDailySweepCount, 0, 2, next.auxDailySweepCount);
  }
  if (input.pushCooldownMinutes !== undefined) {
    next.pushCooldownMinutes = clampInt(input.pushCooldownMinutes, 5, 360, next.pushCooldownMinutes);
  }
  if (input.maxDailyPushes !== undefined) {
    next.maxDailyPushes = clampInt(input.maxDailyPushes, 1, 20, next.maxDailyPushes);
  }
  if (input.baseSlots && typeof input.baseSlots === 'object') {
    const merged = {};
    for (const tier of POLICY_TIERS) {
      merged[tier] = {
        ...next.baseSlots[tier],
        ...(input.baseSlots[tier] && typeof input.baseSlots[tier] === 'object' ? input.baseSlots[tier] : {}),
      };
    }
    next.baseSlots = cloneBaseSlots(merged);
  }
  return next;
}

function isApiKeyAccount(account) {
  if (!account || typeof account !== 'object') return false;
  const id = String(account.id || '');
  const plan = String(account.planType || '').toUpperCase();
  return Boolean(
    account.isApiKeyAccount ||
    account.usage?.isApiKeyAccount ||
    plan === 'API_KEY' ||
    id.startsWith('api-key-') ||
    id.startsWith('codex_apikey_'),
  );
}

function isQuarantinedAccount(account, state) {
  const degradedTag = cleanText(state?.iq?.config?.degradedTag) || '弱智';
  const quarantineTag = cleanText(state?.iq?.config?.quarantineTag) || '隔离3天';
  const tags = Array.isArray(account?.tags) ? account.tags : [];
  if (tags.some((t) => DEFAULT_BAD_TAGS.includes(t) || t === degradedTag || t === quarantineTag)) {
    return true;
  }
  const iqStatus = cleanText(
    account?.iq?.status ??
    account?.iqState?.status ??
    state?.iq?.accounts?.[account?.id]?.status ??
    '',
  ).toLowerCase();
  return QUARANTINED_IQ_STATUSES.has(iqStatus);
}

function resolveSnapshotAt(state) {
  const candidates = [state?.checkedAt, state?.syncedAt, state?.updatedAt];
  for (const ts of candidates) {
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return null;
}

function hasEffectiveApiFallback(platform, state) {
  if (!state || typeof state !== 'object') return false;
  if (state.providerMode === 'api') return true;
  if (platform === 'codex') {
    const q1Blocked = Boolean(state?.q1?.gptBlocked || state?.q1?.status === 'blocked' || state?.q1Blocked);
    if (q1Blocked) return false;
    return Boolean(state.apiFallback && state.fallbackMode && state.fallbackMode !== 'off');
  }
  return Boolean(state.apiFallback);
}

export function summarizePlatformPool(platform, state, at = Date.now(), staleMs = 10 * MINUTE_MS) {
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  let eligibleCount = 0;
  let quarantinedCount = 0;
  let usableCount = 0;
  const fiveHourValues = [];
  const weeklyValues = [];

  const managedMode = platform === 'codex'
    ? Boolean(state?.cockpitManaged || state?.managedMode)
    : false;

  for (const acc of accounts) {
    if (!acc || typeof acc !== 'object') continue;
    if (acc.skipped === true || acc.excluded === true) continue;
    if (isApiKeyAccount(acc)) continue;

    if (isQuarantinedAccount(acc, state)) {
      quarantinedCount += 1;
      if (!managedMode || acc.inApiPool !== false) eligibleCount += 1;
      continue;
    }

    if (managedMode && acc.inApiPool === false) continue;
    if (acc.valid === false) continue;

    eligibleCount += 1;
    usableCount += 1;
    const fhValid = acc.fiveHour && acc.fiveHour.valid !== false && Number.isFinite(acc.fiveHour.remaining);
    const wkValid = acc.weekly && acc.weekly.valid !== false && Number.isFinite(acc.weekly.remaining);
    if (fhValid) fiveHourValues.push(acc.fiveHour.remaining);
    if (wkValid) weeklyValues.push(acc.weekly.remaining);
  }

  const avg = (arr) => (arr.length ? Math.round(arr.reduce((s, v) => s + v, 0) / arr.length) : null);
  const avgFiveHour = avg(fiveHourValues);
  const avgWeekly = avg(weeklyValues);

  let bottleneckWindow = 'none';
  let bottleneckPct = null;
  if (usableCount === 0) {
    bottleneckWindow = 'none';
    bottleneckPct = 0;
  } else if (avgFiveHour !== null && avgWeekly !== null) {
    if (avgFiveHour <= avgWeekly) {
      bottleneckWindow = 'fiveHour';
      bottleneckPct = avgFiveHour;
    } else {
      bottleneckWindow = 'weekly';
      bottleneckPct = avgWeekly;
    }
  } else if (avgFiveHour !== null) {
    bottleneckWindow = 'fiveHour';
    bottleneckPct = avgFiveHour;
  } else if (avgWeekly !== null) {
    bottleneckWindow = 'weekly';
    bottleneckPct = avgWeekly;
  }

  const snapshotAt = resolveSnapshotAt(state);
  const stale = snapshotAt === null || (at - snapshotAt) > staleMs;
  const q1Blocked = platform === 'codex'
    ? Boolean(state?.q1?.gptBlocked || state?.q1?.status === 'blocked' || state?.q1Blocked)
    : false;

  return {
    platform,
    usableCount,
    eligibleCount,
    quarantinedCount,
    avgFiveHour,
    avgWeekly,
    bottleneckWindow,
    bottleneckPct,
    nextRecoveryAt: Number.isFinite(state?.poolSummary?.nextRecoveryAt) ? state.poolSummary.nextRecoveryAt : null,
    q1Blocked,
    managedMode,
    hasApiFallback: hasEffectiveApiFallback(platform, state),
    snapshotAt,
    stale,
  };
}

function compactIntel(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return {
    source: entry.source ?? null,
    eventId: entry.eventId ?? null,
    level: entry.level ?? null,
    mode: entry.mode ?? null,
    confidence: Number.isFinite(entry.confidence) ? entry.confidence : null,
    summary: cleanText(entry.summary || '').slice(0, 180),
    expiresAt: Number.isFinite(entry.expiresAt) ? entry.expiresAt : null,
    judgedBy: entry.judgedBy ?? null,
  };
}

function resolveBaseTierFromPools(codex, agy, prevState, at, minDwellMs) {
  const prevTier = prevState?.tier ?? null;
  const prevBaseTier = prevState?.baseTier
    ?? (prevTier === 'SPRINT' || prevTier === 'SOFT_SPRINT' ? 'FULL' : prevTier);
  const changedAt = Number.isFinite(prevState?.changedAt) ? prevState.changedAt : 0;
  const dwellElapsed = !prevTier || (at - changedAt) >= minDwellMs;

  if (codex.usableCount === 0 && agy.usableCount === 0 && !codex.hasApiFallback && !agy.hasApiFallback) {
    return { baseTier: 'EMERGENCY', reason: '双池均无可用账号且未开启有效 API 保底' };
  }
  if (codex.usableCount === 0 && codex.q1Blocked) {
    return { baseTier: 'EMERGENCY', reason: '主力 Codex 池见底且 q1 保底已熔断' };
  }

  if (codex.usableCount === 0) {
    return { baseTier: 'CONSERVATIVE', reason: 'Codex 无可用账号，保留备用池保守运行' };
  }
  if (agy.usableCount === 0) {
    return { baseTier: 'CONSERVATIVE', reason: 'Antigravity 无可用账号，保留备用池保守运行' };
  }

  const bottlenecks = [codex.bottleneckPct, agy.bottleneckPct].filter((v) => Number.isFinite(v));
  if (!bottlenecks.length) {
    return { baseTier: 'CONSERVATIVE', reason: '双池暂无有效额度水位数据' };
  }
  const effective = Math.min(...bottlenecks);

  if (effective < 20) {
    return { baseTier: 'CONSERVATIVE', reason: `关键瓶颈水位偏低（${effective}% < 20%）` };
  }

  if (prevBaseTier === 'CONSERVATIVE') {
    if (effective >= 32 && dwellElapsed) {
      return {
        baseTier: effective >= 70 ? 'FULL' : 'BALANCED',
        reason: `瓶颈水位回升至 ${effective}% 且已满驻留期`,
      };
    }
    const waitReason = effective < 32
      ? `瓶颈水位 ${effective}% 未达恢复阈值 32%（防抖保持保守）`
      : '未满最小驻留期，防抖保持保守';
    return { baseTier: 'CONSERVATIVE', reason: waitReason };
  }

  if (prevBaseTier === 'FULL') {
    if (effective >= 55) {
      return { baseTier: 'FULL', reason: `双池健康，瓶颈水位 ${effective}% ≥ 55%（死区保持全速）` };
    }
    return { baseTier: 'BALANCED', reason: `瓶颈水位降至 ${effective}% < 55%，回落均衡` };
  }

  if (effective >= 70) {
    return { baseTier: 'FULL', reason: `双池健康且瓶颈水位充足（${effective}% ≥ 70%）` };
  }
  return { baseTier: 'BALANCED', reason: `双池可用，瓶颈水位处于正常区间（${effective}%）` };
}

/**
 * Pure zero-LLM concurrency policy evaluator with hysteresis deadbands,
 * stale-snapshot cap, and intel safety cushions.
 */
export function evaluateConcurrencyPolicy({
  codexState = null,
  antigravityState = null,
  intel = null,
  prevState = null,
  config = DEFAULT_POLICY_CONFIG,
  now = Date.now(),
} = {}) {
  const cfg = sanitizePolicyConfig(config);
  const minDwellMs = cfg.minDwellMinutes * MINUTE_MS;
  const staleMs = cfg.staleMinutes * MINUTE_MS;
  const baseSlotsTable = cfg.baseSlots;

  const codex = summarizePlatformPool('codex', codexState, now, staleMs);
  const antigravity = summarizePlatformPool('antigravity', antigravityState, now, staleMs);
  const stale = codex.stale && antigravity.stale;

  const reasons = [];
  let { baseTier, reason: baseReason } = resolveBaseTierFromPools(codex, antigravity, prevState, now, minDwellMs);
  reasons.push(baseReason);

  if (stale && baseTier !== 'EMERGENCY') {
    baseTier = 'CONSERVATIVE';
    reasons.push(`双池快照超过 ${cfg.staleMinutes} 分钟未更新（stale），封顶保守并发`);
  }

  const getIntelFor = (platform) => {
    if (!intel) return null;
    if (typeof intel.getEffectiveIntelForPlatform === 'function') {
      return intel.getEffectiveIntelForPlatform(platform, now);
    }
    return intel[platform] ?? null;
  };

  const codexIntel = getIntelFor('codex');
  const agyIntel = getIntelFor('antigravity');

  const slots = { ...baseSlotsTable[baseTier] };
  let hitSprint = false;
  let hitSoftSprint = false;

  const applyPlatformIntel = (platform, pool, entry) => {
    if (!entry) return;
    const label = PLATFORM_LABELS[platform];
    const mode = entry.mode;
    const slotKeys = PLATFORM_SLOT_KEYS[platform];
    const isManual = entry.source === 'override';
    const srcTag = isManual
      ? '人工覆写'
      : entry.judgedBy === 'local_jump'
        ? '本机回血验真'
        : entry.judgedBy === 'aux'
          ? '辅会话研判'
          : `${entry.level || 'L?'} 情报`;

    if (mode === 'cooldown') {
      reasons.push(
        isManual
          ? `${label} 人工覆写降温，按正常周配速`
          : `${label} 近期官方收口，按正常周配速`,
      );
      return;
    }

    if (mode !== 'sprint' && mode !== 'soft_sprint') return;

    if (stale) {
      reasons.push(`${label} 命中 ${srcTag}，但数据过期（stale），禁止升入冲刺`);
      return;
    }

    if (baseTier === 'EMERGENCY' || baseTier === 'CONSERVATIVE') {
      reasons.push(`${label} 命中 ${srcTag}，但当前处于 ${TIER_LABELS[baseTier]}，严禁越过安全垫冲刺`);
      return;
    }

    const weekly = pool.avgWeekly;
    if (mode === 'sprint') {
      if (!Number.isFinite(weekly) || weekly < 10) {
        reasons.push(`${label} 命中 ${srcTag}，但周均余量 ${weekly ?? '—'}% < 10% 安全垫，阻断全速冲刺`);
        return;
      }
      for (const k of slotKeys) {
        slots[k] = Math.max(slots[k], baseSlotsTable.SPRINT[k]);
      }
      hitSprint = true;
      reasons.push(
        `${label} 命中 ${srcTag}（${entry.confidence ?? 100}分），周均 ${weekly}% 满足 10% 安全垫，开启全速冲刺`,
      );
      return;
    }

    if (mode === 'soft_sprint') {
      if (!Number.isFinite(weekly) || weekly < 30) {
        reasons.push(`${label} 命中 ${srcTag}，但周均余量 ${weekly ?? '—'}% < 30% 安全垫，阻断温和冲刺`);
        return;
      }
      for (const k of slotKeys) {
        slots[k] = Math.min(baseSlotsTable.SPRINT[k], slots[k] + 1);
      }
      hitSoftSprint = true;
      reasons.push(
        `${label} 命中 ${srcTag}（${entry.confidence ?? 70}分），周均 ${weekly}% 满足 30% 安全垫，对应线路 +1`,
      );
    }
  };

  applyPlatformIntel('codex', codex, codexIntel);
  applyPlatformIntel('antigravity', antigravity, agyIntel);

  const tier = hitSprint ? 'SPRINT' : hitSoftSprint ? 'SOFT_SPRINT' : baseTier;
  const previousTier = prevState?.tier ?? null;
  const changed = previousTier !== null && previousTier !== tier;
  const changedAt = changed
    ? now
    : (Number.isFinite(prevState?.changedAt) ? prevState.changedAt : now);
  const prevTier = changed ? previousTier : (prevState?.prevTier ?? null);

  return {
    tier,
    tierLabel: TIER_LABELS[tier],
    baseTier,
    prevTier,
    changed,
    changedAt,
    updatedAt: now,
    stale,
    slots,
    reasons,
    platforms: { codex, antigravity },
    activeIntel: {
      codex: compactIntel(codexIntel),
      antigravity: compactIntel(agyIntel),
    },
  };
}

export function writePolicySnapshotAtomic(snapshotPath, payload) {
  if (!snapshotPath) return false;
  mkdirSync(dirname(snapshotPath), { recursive: true });
  const tmpPath = `${snapshotPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmpPath, snapshotPath);
  return true;
}

function buildDiskFingerprint(result) {
  return JSON.stringify({
    tier: result.tier,
    stale: result.stale,
    slots: result.slots,
    reasons: result.reasons,
    codexUsable: result.platforms.codex.usableCount,
    codexBottleneck: result.platforms.codex.bottleneckPct,
    agyUsable: result.platforms.antigravity.usableCount,
    agyBottleneck: result.platforms.antigravity.bottleneckPct,
    activeIntel: result.activeIntel,
  });
}

function toCompactResult(result, platformFilter = null) {
  const platforms = platformFilter
    ? { [platformFilter]: result.platforms[platformFilter] }
    : result.platforms;
  const activeIntel = platformFilter
    ? { [platformFilter]: result.activeIntel[platformFilter] }
    : result.activeIntel;
  return {
    tier: result.tier,
    tierLabel: result.tierLabel,
    stale: result.stale,
    slots: { ...result.slots },
    platforms,
    reasons: [...result.reasons],
    activeIntel,
    updatedAt: result.updatedAt,
  };
}

export function createConcurrencyPolicy({
  storage,
  antigravity,
  codex,
  intel,
  dispatcher,
  snapshotPath = DEFAULT_POLICY_SNAPSHOT_PATH,
  getControlPort = () => null,
  now = Date.now,
  onChanged = () => {},
} = {}) {
  let config = sanitizePolicyConfig(DEFAULT_POLICY_CONFIG);
  let logs = [];
  let lastDiskFingerprint = null;
  let nextCheckAt = null;
  let lastEval = evaluateConcurrencyPolicy({
    codexState: null,
    antigravityState: null,
    intel: null,
    prevState: null,
    config,
    now: now(),
  });

  function appendLog(kind, message) {
    const entry = {
      id: `${now()}-${Math.random().toString(16).slice(2, 8)}`,
      at: now(),
      kind,
      message: cleanText(message).slice(0, 240),
    };
    logs = [entry, ...logs].slice(0, LOGS_LIMIT);
    void Promise.resolve()
      .then(() => storage?.set?.(POLICY_LOGS_STORAGE_KEY, logs))
      .catch(() => {});
  }

  function persistState() {
    return Promise.resolve()
      .then(() => storage?.set?.(POLICY_STATE_STORAGE_KEY, {
        tier: lastEval.tier,
        baseTier: lastEval.baseTier,
        prevTier: lastEval.prevTier,
        changedAt: lastEval.changedAt,
        updatedAt: lastEval.updatedAt,
      }))
      .catch(() => {});
  }

  function persistConfig() {
    return Promise.resolve()
      .then(() => storage?.set?.(POLICY_CONFIG_STORAGE_KEY, config))
      .catch(() => {});
  }

  const ready = Promise.all([
    Promise.resolve().then(() => storage?.get?.(POLICY_CONFIG_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_STATE_STORAGE_KEY)).catch(() => null),
    Promise.resolve().then(() => storage?.get?.(POLICY_LOGS_STORAGE_KEY)).catch(() => null),
    intel?.ready,
    dispatcher?.ready,
  ]).then(([savedConfig, savedState, savedLogs]) => {
    if (savedConfig && typeof savedConfig === 'object') {
      config = sanitizePolicyConfig(savedConfig, DEFAULT_POLICY_CONFIG);
    }
    if (savedState && typeof savedState === 'object' && POLICY_TIERS.includes(savedState.tier)) {
      lastEval = {
        ...lastEval,
        tier: savedState.tier,
        tierLabel: TIER_LABELS[savedState.tier],
        baseTier: POLICY_TIERS.includes(savedState.baseTier) ? savedState.baseTier : savedState.tier,
        prevTier: POLICY_TIERS.includes(savedState.prevTier) ? savedState.prevTier : null,
        changedAt: Number.isFinite(savedState.changedAt) ? savedState.changedAt : now(),
        updatedAt: Number.isFinite(savedState.updatedAt) ? savedState.updatedAt : now(),
      };
    }
    if (Array.isArray(savedLogs)) {
      logs = savedLogs.slice(0, LOGS_LIMIT);
    }
  });

  function maybePersistSnapshot(result) {
    if (!snapshotPath) return;
    const fp = buildDiskFingerprint(result);
    if (fp === lastDiskFingerprint) return;
    try {
      writePolicySnapshotAtomic(snapshotPath, toCompactResult(result));
      lastDiskFingerprint = fp;
    } catch (err) {
      appendLog('error', `无法写入策略快照：${err?.message || 'IO_ERR'}`);
    }
  }

  async function evaluate({ allowDispatch = true } = {}) {
    await ready;
    const at = now();
    const [codexState, antigravityState] = await Promise.all([
      codex?.read ? codex.read().catch(() => null) : null,
      antigravity?.read ? antigravity.read().catch(() => null) : null,
    ]);

    if (intel && config.enabled) {
      if (Array.isArray(codexState?.accounts)) {
        intel.detectLocalPoolJump('codex', codexState.accounts, at);
      }
      if (Array.isArray(antigravityState?.accounts)) {
        intel.detectLocalPoolJump('antigravity', antigravityState.accounts, at);
      }
    }

    const prevTier = lastEval.tier;
    const nextEval = evaluateConcurrencyPolicy({
      codexState,
      antigravityState,
      intel,
      prevState: {
        tier: lastEval.tier,
        baseTier: lastEval.baseTier,
        prevTier: lastEval.prevTier,
        changedAt: lastEval.changedAt,
      },
      config,
      now: at,
    });
    lastEval = nextEval;
    maybePersistSnapshot(nextEval);

    if (nextEval.changed) {
      appendLog('tier', `${prevTier} → ${nextEval.tier}｜${nextEval.reasons[0] || ''}`);
      await persistState();
      if (allowDispatch && dispatcher && config.enabled) {
        const pushRes = await dispatcher.pushToMainSession({
          prevTier,
          tier: nextEval.tier,
          slots: nextEval.slots,
          reason: nextEval.reasons.join('；'),
          manual: false,
        });
        if (pushRes?.sent) appendLog('push', `已推送主会话：${prevTier}→${nextEval.tier}`);
      }
    }

    if (allowDispatch && dispatcher && intel && config.enabled) {
      const pendingAux = intel.getUnreviewedAuxEvents(at);
      if (pendingAux.length > 0 && config.auxAutoWake) {
        const wakeRes = await dispatcher.wakeAuxSession({
          events: pendingAux,
          reason: `发现 ${pendingAux.length} 条待复核重置线索`,
          controlPort: getControlPort(),
          manual: false,
        });
        if (wakeRes?.sent && wakeRes.eventIds?.length) {
          await intel.markAuxDispatched(wakeRes.eventIds);
          appendLog('aux', `已唤醒辅会话复核 ${wakeRes.eventIds.length} 条线索`);
        }
      }
      await dispatcher.maybeRunScheduledAuxSweep({ controlPort: getControlPort(), at });
    }

    onChanged();
    return nextEval;
  }

  function snapshot() {
    const intelSnap = intel?.snapshot ? intel.snapshot() : {
      lastFetchedAt: null,
      fetching: false,
      sources: [],
      events: [],
      localJumps: [],
      override: null,
    };
    return {
      tier: lastEval.tier,
      tierLabel: lastEval.tierLabel,
      prevTier: lastEval.prevTier,
      changedAt: lastEval.changedAt,
      updatedAt: lastEval.updatedAt,
      nextCheckAt,
      stale: lastEval.stale,
      slots: { ...lastEval.slots },
      reasons: [...lastEval.reasons],
      platforms: {
        codex: { ...lastEval.platforms.codex },
        antigravity: { ...lastEval.platforms.antigravity },
      },
      override: intelSnap.override ?? null,
      intel: {
        lastFetchedAt: intelSnap.lastFetchedAt ?? null,
        fetching: Boolean(intelSnap.fetching),
        sources: Array.isArray(intelSnap.sources) ? intelSnap.sources : [],
        events: Array.isArray(intelSnap.events) ? intelSnap.events : [],
        localJumps: Array.isArray(intelSnap.localJumps) ? intelSnap.localJumps : [],
      },
      config: { ...config, intelPollMinutes: config.pollMinutes, baseSlots: cloneBaseSlots(config.baseSlots) },
      dispatchStats: dispatcher?.stats ? dispatcher.stats() : null,
      logs: [...logs],
      controlPort: getControlPort(),
    };
  }

  async function read() {
    await ready;
    if (lastEval.updatedAt === null || lastEval.stale) {
      await evaluate({ allowDispatch: false });
    }
    return snapshot();
  }

  async function getCompactPolicy(platform = null) {
    await ready;
    if (lastEval.updatedAt === null || lastEval.stale) {
      await evaluate({ allowDispatch: false });
    }
    return toCompactResult(lastEval, platform);
  }

  async function refreshIntel() {
    await ready;
    if (!intel) return { success: false, snapshot: snapshot(), errors: ['情报模块未启用'] };
    const res = await intel.refresh();
    await evaluate({ allowDispatch: true });
    return {
      success: res.success,
      errors: res.errors ?? [],
      snapshot: snapshot(),
    };
  }

  async function setConfig(patch) {
    await ready;
    if (!patch || typeof patch !== 'object') {
      return { success: false, reason: '无效的配置参数', snapshot: snapshot() };
    }
    config = sanitizePolicyConfig(patch, config);
    await persistConfig();
    appendLog('config', '已更新动态并发策略配置');
    await evaluate({ allowDispatch: false });
    return { success: true, snapshot: snapshot() };
  }

  async function setOverride(input) {
    await ready;
    if (!intel) return { success: false, reason: '情报模块未启用', snapshot: snapshot() };
    const res = await intel.setOverride(input);
    if (!res.success) return { success: false, reason: res.reason, snapshot: snapshot() };
    await evaluate({ allowDispatch: true });
    return { success: true, snapshot: snapshot() };
  }

  async function reportIntel(input) {
    await ready;
    if (!intel) return { success: false, reason: '情报模块未启用', snapshot: snapshot() };
    const res = await intel.reportIntel(input);
    if (!res.success) return { success: false, reason: res.reason, snapshot: snapshot() };
    await evaluate({ allowDispatch: true });
    return { success: true, policy: toCompactResult(lastEval), snapshot: snapshot() };
  }

  async function listOrcaSessions() {
    await ready;
    if (!dispatcher) return { ok: false, checkedAt: now(), bots: [], error: '调度模块未启用' };
    return dispatcher.listOrcaBotsAndChats();
  }

  async function wakeAuxNow() {
    await ready;
    if (!dispatcher) return { success: false, error: '调度模块未启用', snapshot: snapshot() };
    const pending = intel ? intel.getUnreviewedAuxEvents(now()) : [];
    const res = await dispatcher.wakeAuxSession({
      events: pending,
      reason: '手动派发辅会话情报研判',
      controlPort: getControlPort(),
      manual: true,
    });
    if (res.sent && res.eventIds?.length && intel) {
      await intel.markAuxDispatched(res.eventIds);
    }
    return {
      success: Boolean(res.sent),
      ...(res.sent ? { message: `已派发辅会话研判（${res.subject}）` } : { error: res.error || (res.skipped === 'no_aux_bot' ? '未配置辅会话 Bot' : '未发送') }),
      snapshot: snapshot(),
    };
  }

  async function testMainPush() {
    await ready;
    if (!dispatcher) return { success: false, error: '调度模块未启用', snapshot: snapshot() };
    const res = await dispatcher.pushToMainSession({
      prevTier: lastEval.prevTier || lastEval.tier,
      tier: lastEval.tier,
      slots: lastEval.slots,
      reason: `手动测试推送 · ${lastEval.reasons[0] || '连通性检查'}`,
      manual: true,
    });
    return {
      success: Boolean(res.sent),
      ...(res.sent ? { message: `已推送测试提醒至主会话（${res.subject}）` } : { error: res.error || (res.skipped === 'no_main_bot' ? '未配置主会话 Bot' : '未发送') }),
      snapshot: snapshot(),
    };
  }

  async function clearLogs() {
    await ready;
    logs = [];
    try { await storage?.set?.(POLICY_LOGS_STORAGE_KEY, []); } catch { /* ignore */ }
    onChanged();
    return { success: true, snapshot: snapshot() };
  }

  return {
    ready,
    evaluate,
    read,
    snapshot,
    getCompactPolicy,
    refreshIntel,
    setConfig,
    setOverride,
    reportIntel,
    listOrcaSessions,
    wakeAuxNow,
    testMainPush,
    clearLogs,
    getConfig: () => ({ ...config }),
    setNextCheckAt: (ts) => { nextCheckAt = ts; },
    appendLog,
  };
}
