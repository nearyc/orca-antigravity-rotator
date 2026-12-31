import http from 'node:http';
import { cleanRedactedText, redactValue } from './redact.mjs';
import { cleanText } from './switch-history.mjs';

export const DEFAULT_CONTROL_PORT = 18472;
export const MCP_PROTOCOL_VERSION = '2025-03-26';

// Kept intentionally tiny so every agent session pays minimal context overhead.
export const MCP_INSTRUCTIONS = 'Check or recover Codex/Antigravity quota before reporting exhaustion or stalling.';

const SWITCH_HISTORY_KINDS = new Set([
  'auto',
  'manual',
  'api_fallback',
  'api_recover',
  'provider_manual',
  'reset_credit',
]);

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export const MCP_TOOLS = [
  {
    name: 'rotator_status',
    description: 'Get compact quota, billing mode, and recent switch state for codex or antigravity.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['codex', 'antigravity'],
          description: 'Omit to inspect both platforms.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rotator_recover',
    description: 'Refresh quota and switch account or API fallback if exhausted. Returns action: retry/wake when already_switched, already_in_api, switched_account, or switched_to_api.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['codex', 'antigravity'],
        },
        allowApiFallback: {
          type: 'boolean',
          description: 'Allow API fallback if enabled and no reserve account is available (default true).',
        },
        failedSince: {
          type: 'number',
          description: 'Optional epoch ms when the quota error occurred.',
        },
      },
      required: ['platform'],
      additionalProperties: false,
    },
  },
  {
    name: 'rotator_monitor',
    description: 'Get objective dual-platform pool health, remaining token capacity estimates, local daily/7d token usage, q1 status, active reset intel, and soft concurrency recommendation blackboard.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['codex', 'antigravity'],
          description: 'Omit to inspect both platforms.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rotator_policy',
    description: 'Alias for rotator_monitor returning the same objective dual-platform pool status JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['codex', 'antigravity'],
          description: 'Omit to inspect both platforms.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'rotator_set_recommendation',
    description: 'Write the 4-item soft concurrency recommendation blackboard (astra, helium, neon, webNeon) and append a change history record.',
    inputSchema: {
      type: 'object',
      properties: {
        astra: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
        helium: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
        neon: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
        webNeon: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
        reason: { type: 'string' },
        updatedBy: { type: 'string' },
        expectedVersion: { type: ['integer', 'null'], minimum: 0 },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'rotator_intel_report',
    description: 'Submit structured reset-intel review verdict or verifiedNoNewIntel heartbeat from auxiliary session. provider must be exactly "codex" or "antigravity"; summary <= 200 chars.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['codex', 'antigravity'], description: 'Must be exactly "codex" or "antigravity".' },
        level: { type: 'string', enum: ['L0', 'L1', 'L2', 'L3'] },
        confidence: { type: 'number', minimum: 0, maximum: 100 },
        mode: { type: 'string', enum: ['sprint', 'soft_sprint', 'cooldown', 'none'] },
        basedOnEventAt: { type: ['number', 'string'] },
        windowEndAt: { type: ['number', 'string'] },
        ttlHours: { type: 'number' },
        summary: { type: 'string', maxLength: 200, description: 'Verdict summary (<= 200 chars).' },
        sourceUrl: { type: 'string' },
        eventId: { type: 'string' },
        basedOnEventId: { type: 'string' },
        expectedClearGeneration: { type: ['integer', 'null'], minimum: 0 },
        overrideActive: { type: 'boolean', description: 'Set true only when explicitly overturning an active unexpired L3/sprint with verified contradictory evidence.' },
        verifiedNoNewIntel: { type: 'boolean', description: 'Lightweight heartbeat recording that this platform was inspected with no new intel.' },
        note: { type: 'string', maxLength: 120, description: 'Optional short heartbeat note.' },
      },
      required: ['provider'],
      additionalProperties: false,
    },
  },
  {
    name: 'rotator_notify_main',
    description: 'Escalate a verified alert or reset signal from auxiliary session to the bound main session using normal or urgent push quotas.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string', maxLength: 200 },
        reason: { type: 'string' },
        alertKind: { type: 'string' },
        priority: { type: 'string', enum: ['normal', 'urgent'], description: 'Optional priority; urgent requires a server-verified major flip/drop/override.' },
      },
      required: ['title', 'summary'],
      additionalProperties: false,
    },
  },
];

const REC_ALLOWED_KEYS = ['astra', 'helium', 'neon', 'webNeon', 'reason', 'updatedBy', 'expectedVersion'];
const INTEL_ALLOWED_KEYS = new Set([
  'provider',
  'level',
  'confidence',
  'mode',
  'basedOnEventAt',
  'windowEndAt',
  'ttlHours',
  'summary',
  'sourceUrl',
  'eventId',
  'basedOnEventId',
  'expectedClearGeneration',
  'overrideActive',
  'verifiedNoNewIntel',
  'note',
]);
const INTEL_CLEAR_ALLOWED_KEYS = new Set(['platform', 'provider']);
const NOTIFY_MAIN_ALLOWED_KEYS = new Set(['title', 'summary', 'reason', 'alertKind', 'priority']);
const INTEL_CONFLICT_REASONS = new Set([
  'superseded_by_newer_evidence',
  'stale_after_clear',
  'cross_platform_event_id',
  'missing_evidence_baseline',
  'expired_or_invalid_evidence',
  'cannot_downgrade_active_l3',
]);

function pickExternalRecommendation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const picked = {};
  for (const key of REC_ALLOWED_KEYS) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) picked[key] = raw[key];
  }
  // External HTTP/MCP callers can NEVER spoof source: 'manual' or notifyMain: true.
  picked.source = 'main_session';
  picked.notifyMain = false;
  return picked;
}

function validateAndPickObject(raw, allowedSet) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须为 JSON 对象' };
  }
  const unknown = Object.keys(raw).filter((k) => !allowedSet.has(k));
  if (unknown.length > 0) {
    const safeKeys = unknown.slice(0, 5).map((k) => cleanRedactedText(k, 40)).join(', ');
    return { ok: false, error: `包含未允许的字段：${safeKeys}` };
  }
  const picked = {};
  for (const key of allowedSet) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) picked[key] = raw[key];
  }
  return { ok: true, value: picked };
}

function validateIntelPayload(raw) {
  const validated = validateAndPickObject(raw, INTEL_ALLOWED_KEYS);
  if (!validated.ok) return validated;
  const v = validated.value;
  if (Object.hasOwn(v, 'expectedClearGeneration') && v.expectedClearGeneration !== null) {
    const gen = v.expectedClearGeneration;
    if (!Number.isInteger(gen) || gen < 0) {
      return { ok: false, error: 'expectedClearGeneration 必须为非负整数' };
    }
  }
  if (v.verifiedNoNewIntel !== undefined && typeof v.verifiedNoNewIntel !== 'boolean') {
    return { ok: false, error: 'verifiedNoNewIntel 必须为布尔值' };
  }
  if (v.overrideActive !== undefined && typeof v.overrideActive !== 'boolean') {
    return { ok: false, error: 'overrideActive 必须为布尔值' };
  }
  if (v.note !== undefined && typeof v.note !== 'string') {
    return { ok: false, error: 'note 必须为字符串' };
  }
  if (v.verifiedNoNewIntel === true) {
    if (typeof v.provider !== 'string' || !normalizePlatform(v.provider)) {
      return { ok: false, error: 'provider 必须为 "codex" 或 "antigravity"' };
    }
    return {
      ok: true,
      value: {
        provider: normalizePlatform(v.provider),
        verifiedNoNewIntel: true,
        ...(v.note !== undefined ? { note: cleanRedactedText(v.note.trim(), 120) } : {}),
      },
    };
  }
  return validated;
}

function validateNotifyMainPayload(raw) {
  const validated = validateAndPickObject(raw, NOTIFY_MAIN_ALLOWED_KEYS);
  if (!validated.ok) return validated;
  const { title, summary, reason, alertKind, priority } = validated.value;
  if (typeof title !== 'string' || !cleanRedactedText(title.trim(), 120)) {
    return { ok: false, error: 'title 必须为非空字符串' };
  }
  if (typeof summary !== 'string' || !cleanRedactedText(summary.trim(), 200)) {
    return { ok: false, error: 'summary 必须为非空字符串' };
  }
  if (reason !== undefined && typeof reason !== 'string') {
    return { ok: false, error: 'reason 必须为字符串' };
  }
  if (alertKind !== undefined && typeof alertKind !== 'string') {
    return { ok: false, error: 'alertKind 必须为字符串' };
  }
  if (priority !== undefined && priority !== 'normal' && priority !== 'urgent') {
    return { ok: false, error: 'priority 必须为 "normal" 或 "urgent"' };
  }
  return {
    ok: true,
    value: {
      title: cleanRedactedText(title.trim(), 120),
      summary: cleanRedactedText(summary.trim(), 200),
      ...(reason !== undefined ? { reason: cleanRedactedText(reason.trim(), 120) } : {}),
      ...(alertKind !== undefined ? { alertKind: cleanRedactedText(alertKind.trim(), 40) } : {}),
      ...(priority !== undefined ? { priority } : {}),
    },
  };
}

function safeErrorText(err, fallback = 'Internal error') {
  return cleanRedactedText(err?.message || fallback, 180) || fallback;
}

const BASE_MCP_TOOL_NAMES = new Set(['rotator_status', 'rotator_recover']);

function normalizePlatform(value) {
  const cleaned = cleanText(value).toLowerCase();
  if (cleaned === 'codex') return 'codex';
  if (cleaned === 'antigravity' || cleaned === 'agy') return 'antigravity';
  return null;
}

function latestSwitchEntry(state) {
  const list = Array.isArray(state?.switchHistory) ? state.switchHistory : [];
  for (const entry of list) {
    if (entry?.success && SWITCH_HISTORY_KINDS.has(entry.kind) && Number.isFinite(entry.at)) {
      return entry;
    }
  }
  return null;
}

function compactWindow(win) {
  if (!win) return null;
  return {
    remaining: Number.isFinite(win.remaining) ? win.remaining : null,
    valid: Boolean(win.valid),
    resetsAt: Number.isFinite(win.resetsAt) ? win.resetsAt : null,
  };
}

export function buildCompactPlatformStatus(state) {
  if (!state) return null;
  const active = Array.isArray(state.accounts) ? state.accounts.find((a) => a.active) : null;
  const last = latestSwitchEntry(state);
  const inApiMode = state.providerMode === 'api';
  const result = {
    platform: state.platform ?? null,
    providerMode: inApiMode ? 'api' : 'account',
    autoFallbackActive: Boolean(state.autoFallbackActive),
    apiFallbackEnabled: Boolean(state.apiFallback),
    autoRotateEnabled: Boolean(state.auto),
    allLow: Boolean(state.allLow),
    paused: Boolean(state.paused),
    hasAlternative: Boolean(state.nextId),
    usableCount: state.poolSummary?.usableCount ?? 0,
    eligibleCount: state.poolSummary?.eligibleCount ?? 0,
    nextRecoveryAt: state.poolSummary?.nextRecoveryAt ?? null,
    current: active
      ? {
          fiveHour: compactWindow(active.fiveHour),
          weekly: compactWindow(active.weekly),
          low: Boolean(active.low),
          valid: Boolean(active.valid),
        }
      : null,
    lastSwitchAt: last?.at ?? null,
    lastSwitchKind: last?.kind ?? null,
    lastSwitchReason: last?.reason ?? null,
    error: state.error ?? null,
    policy: state.policy ?? null,
  };
  if (state.platform === 'codex') {
    result.automationMode = state.automationMode ?? 'plugin';
    result.fallbackMode = state.fallbackMode ?? 'off';
    result.relayActive = Boolean(state.relayActive);
  }
  return result;
}

function stringifyRedacted(payload) {
  return JSON.stringify(redactValue(payload));
}

function writeJson(res, statusCode, payload, extraHeaders = {}, { redact = true } = {}) {
  const body = redact ? stringifyRedacted(payload) : JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function listenOnPort(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

export function createControlServer({
  antigravity,
  codex,
  policyEngine = null,
  preferredPort = DEFAULT_CONTROL_PORT,
  log = () => {},
} = {}) {
  let server = null;
  let boundPort = null;
  let generation = 0;

  const controllers = { antigravity, codex };
  const exposedTools = policyEngine
    ? MCP_TOOLS
    : MCP_TOOLS.filter((tool) => BASE_MCP_TOOL_NAMES.has(tool.name));

  async function getMonitor(platform = null) {
    if (!policyEngine) {
      throw Object.assign(new Error('Monitor engine is not enabled.'), { statusCode: 503 });
    }
    return typeof policyEngine.getCompactMonitor === 'function'
      ? policyEngine.getCompactMonitor(platform)
      : policyEngine.getCompactPolicy(platform);
  }
  const getPolicy = getMonitor;

  async function getStatus(platform = null) {
    if (platform) {
      const ctrl = controllers[platform];
      if (!ctrl) throw new Error(`Unsupported platform: ${platform}`);
      return buildCompactPlatformStatus(await ctrl.read());
    }
    const [agyState, codexState] = await Promise.all([
      antigravity.read(),
      codex.read(),
    ]);
    return {
      antigravity: buildCompactPlatformStatus(agyState),
      codex: buildCompactPlatformStatus(codexState),
    };
  }

  async function recoverPlatform({ platform, allowApiFallback = true, failedSince = null } = {}) {
    const normalized = normalizePlatform(platform);
    if (!normalized || !controllers[normalized]) {
      return {
        action: 'blocked',
        retryRecommended: false,
        reason: 'platform must be "codex" or "antigravity".',
      };
    }
    const ctrl = controllers[normalized];
    const failedAt = Number.isFinite(failedSince) ? failedSince : null;
    const allowApi = allowApiFallback !== false;

    const beforeState = await ctrl.read();
    const prevSwitchAt = latestSwitchEntry(beforeState)?.at ?? 0;

    // Force a fresh quota read and let the controller apply its normal auto-switch/recovery rules immediately.
    await ctrl.refresh(true, true);
    const afterState = await ctrl.read();
    const afterSwitch = latestSwitchEntry(afterState);
    const afterSwitchAt = afterSwitch?.at ?? 0;
    const compact = buildCompactPlatformStatus(afterState);

    if (afterState.providerMode === 'api') {
      const switchedNow = beforeState.providerMode !== 'api';
      return {
        action: switchedNow ? 'switched_to_api' : 'already_in_api',
        retryRecommended: true,
        reason: switchedNow
          ? 'All usable accounts were exhausted; switched to API fallback mode. Retry or re-wake now.'
          : 'Already running in API fallback mode. Retry or re-wake now.',
        status: compact,
      };
    }

    if (afterSwitchAt > prevSwitchAt) {
      return {
        action: 'switched_account',
        retryRecommended: true,
        reason: afterSwitch?.reason || 'Switched to a healthy account during fresh quota check. Retry or re-wake now.',
        status: compact,
      };
    }

    if (failedAt !== null && afterSwitchAt >= failedAt) {
      return {
        action: 'already_switched',
        retryRecommended: true,
        reason: afterSwitch?.reason || 'An account switch already completed after failedSince. Retry or re-wake now.',
        status: compact,
      };
    }

    if (afterState.error) {
      return {
        action: 'blocked',
        retryRecommended: false,
        reason: afterState.error,
        status: compact,
      };
    }

    if (afterState.paused) {
      return {
        action: 'blocked',
        retryRecommended: false,
        reason: afterState.policy || 'Automation is paused awaiting confirmation.',
        status: compact,
      };
    }

    if (afterState.nextId) {
      const switched = await ctrl.manualSelect('next');
      const finalState = await ctrl.read();
      const finalCompact = buildCompactPlatformStatus(finalState);
      if (switched?.success) {
        return {
          action: 'switched_account',
          retryRecommended: true,
          reason: 'Switched to next available reserve account. Retry or re-wake now.',
          status: finalCompact,
        };
      }
      return {
        action: 'blocked',
        retryRecommended: false,
        reason: switched?.reason || 'Unable to switch to reserve account.',
        status: finalCompact,
      };
    }

    if (allowApi && afterState.apiFallback) {
      const fallbackRes = typeof ctrl.autoFallbackNow === 'function'
        ? await ctrl.autoFallbackNow('LLM 报无额度触发紧急 API 保底')
        : await ctrl.manualSetProvider('api');
      const finalState = await ctrl.read();
      const finalCompact = buildCompactPlatformStatus(finalState);
      if (fallbackRes?.success && finalState.providerMode === 'api') {
        return {
          action: 'switched_to_api',
          retryRecommended: true,
          reason: 'No reserve accounts available; activated API fallback mode. Retry or re-wake now.',
          status: finalCompact,
        };
      }
      return {
        action: 'blocked',
        retryRecommended: false,
        reason: fallbackRes?.reason || 'API fallback is enabled but could not be activated.',
        status: finalCompact,
      };
    }

    return {
      action: 'no_capacity',
      retryRecommended: false,
      reason: allowApi
        ? 'No healthy reserve accounts available and API fallback is disabled.'
        : 'No healthy reserve accounts available.',
      status: compact,
    };
  }

  async function handleMcpMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = msg;
    // Notifications have no `id` and expect no JSON-RPC body.
    if (id === undefined && typeof method === 'string' && method.startsWith('notifications/')) {
      return null;
    }
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'account-rotator', version: '1.1.0' },
          instructions: MCP_INSTRUCTIONS,
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: exposedTools } };
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        if (toolName === 'rotator_status') {
          const platform = args.platform === undefined ? null : normalizePlatform(args.platform);
          if (args.platform !== undefined && !platform) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify({ error: 'platform must be "codex" or "antigravity".' }) }],
              },
            };
          }
          const data = await getStatus(platform);
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: stringifyRedacted(data) }] },
          };
        }
        if (toolName === 'rotator_recover') {
          const data = await recoverPlatform({
            platform: args.platform,
            allowApiFallback: args.allowApiFallback,
            failedSince: args.failedSince,
          });
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: stringifyRedacted(data) }] },
          };
        }
        if ((toolName === 'rotator_monitor' || toolName === 'rotator_policy') && policyEngine) {
          const platform = args.platform === undefined ? null : normalizePlatform(args.platform);
          if (args.platform !== undefined && !platform) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify({ error: 'platform must be "codex" or "antigravity".' }) }],
              },
            };
          }
          const data = await getMonitor(platform);
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: stringifyRedacted(data) }] },
          };
        }
        if (toolName === 'rotator_set_recommendation' && policyEngine) {
          const picked = pickExternalRecommendation(args);
          if (!picked) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid recommendation payload.' }) }],
              },
            };
          }
          const res = await policyEngine.setRecommendation(picked, { allowManualOverride: false });
          if (!res?.success) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{
                  type: 'text',
                  text: stringifyRedacted({
                    success: false,
                    code: res?.code ?? 'invalid_recommendation',
                    error: cleanRedactedText(res?.reason || 'Invalid recommendation payload.', 180),
                    currentVersion: res?.currentVersion ?? null,
                    recommendation: res?.recommendation ?? null,
                  }),
                }],
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: stringifyRedacted({
                  success: true,
                  version: res.version ?? res.recommendation?.version ?? null,
                  pushedToMain: false,
                  pushError: null,
                  recommendation: res.recommendation,
                }),
              }],
            },
          };
        }
        if (toolName === 'rotator_intel_report' && policyEngine) {
          const validated = validateIntelPayload(args);
          if (!validated.ok) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: stringifyRedacted({ success: false, accepted: false, applied: false, reason: validated.error }) }],
              },
            };
          }
          const res = await policyEngine.reportIntel(validated.value);
          if (!res?.success) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{
                  type: 'text',
                  text: stringifyRedacted({
                    success: false,
                    accepted: false,
                    applied: false,
                    ...(res?.code ? { code: res.code } : {}),
                    reason: cleanRedactedText(res?.reason || 'Invalid intel report.', 180),
                    error: cleanRedactedText(res?.reason || 'Invalid intel report.', 180),
                  }),
                }],
              },
            };
          }
          if (res.heartbeat === true) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{
                  type: 'text',
                  text: stringifyRedacted({
                    ok: true,
                    heartbeat: true,
                    provider: res.provider,
                    verifiedAt: res.verifiedAt,
                    ...(res.note ? { note: res.note } : {}),
                  }),
                }],
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: stringifyRedacted({
                  success: true,
                  accepted: true,
                  applied: true,
                  ...(typeof res.eventReviewApplied === 'boolean' ? { eventReviewApplied: res.eventReviewApplied } : {}),
                  ...(typeof res.platformActiveUpdated === 'boolean' ? { platformActiveUpdated: res.platformActiveUpdated } : {}),
                  policy: res.policy,
                }),
              }],
            },
          };
        }
        if (toolName === 'rotator_notify_main' && policyEngine && typeof policyEngine.notifyMain === 'function') {
          const validated = validateNotifyMainPayload(args);
          if (!validated.ok) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: stringifyRedacted({ success: false, sent: false, code: 'invalid_payload', reason: validated.error }) }],
              },
            };
          }
          const res = await policyEngine.notifyMain(validated.value);
          if (!res?.success) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{
                  type: 'text',
                  text: stringifyRedacted({
                    success: false,
                    sent: false,
                    code: res?.code ?? 'notify_rejected',
                    reason: cleanRedactedText(res?.reason || 'Notify main rejected.', 180),
                    error: cleanRedactedText(res?.reason || 'Notify main rejected.', 180),
                    ...(res?.quota ? { quota: res.quota } : {}),
                  }),
                }],
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: stringifyRedacted({
                  success: true,
                  sent: true,
                  subject: res.subject,
                  eventKey: res.eventKey,
                  ...(res.priority ? { priority: res.priority } : {}),
                  ...(res.quota ? { quota: res.quota } : {}),
                }),
              }],
            },
          };
        }
        return jsonRpcError(id, -32601, `Unknown tool: ${cleanRedactedText(toolName, 64)}`);
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ error: safeErrorText(err) }) }],
          },
        };
      }
    }
    return jsonRpcError(id, -32601, `Method not found: ${cleanRedactedText(method, 64)}`);
  }

  async function handleRequest(req, res) {
    // Reject browser cross-origin requests and non-loopback Host headers (DNS rebinding guard).
    if (req.headers?.origin) {
      writeJson(res, 403, { error: 'Origin header rejected for local control API.' });
      return;
    }
    const host = String(req.headers?.host || '');
    if (host && !LOOPBACK_HOST_RE.test(host)) {
      writeJson(res, 403, { error: 'Non-loopback Host header rejected.' });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      writeJson(res, 400, { error: 'Invalid URL.' });
      return;
    }

    const pathname = parsedUrl.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      writeJson(res, 200, {
        ok: true,
        service: 'account-rotator-control',
        port: boundPort,
        mcpUrl: boundPort ? `http://127.0.0.1:${boundPort}/mcp` : null,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/status') {
      const rawPlatform = parsedUrl.searchParams.get('platform');
      const platform = rawPlatform ? normalizePlatform(rawPlatform) : null;
      if (rawPlatform && !platform) {
        writeJson(res, 400, { error: 'platform must be "codex" or "antigravity".' });
        return;
      }
      try {
        writeJson(res, 200, await getStatus(platform));
      } catch (err) {
        writeJson(res, 500, { error: err?.message || 'Status read failed.' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/recover') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: err?.message || 'Invalid JSON body.' });
        return;
      }
      try {
        const result = await recoverPlatform(body);
        const code = result.action === 'blocked' && !result.status ? 400 : 200;
        writeJson(res, code, result);
      } catch (err) {
        writeJson(res, 500, { error: err?.message || 'Recovery failed.' });
      }
      return;
    }

    if (req.method === 'GET' && (pathname === '/monitor' || pathname === '/policy')) {
      const rawPlatform = parsedUrl.searchParams.get('platform');
      const platform = rawPlatform ? normalizePlatform(rawPlatform) : null;
      if (rawPlatform && !platform) {
        writeJson(res, 400, { error: 'platform must be "codex" or "antigravity".' });
        return;
      }
      try {
        writeJson(res, 200, await getMonitor(platform));
      } catch (err) {
        writeJson(res, err?.statusCode || 500, { error: err?.message || 'Monitor read failed.' });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/recommendation') {
      if (!policyEngine) {
        writeJson(res, 503, { error: 'Monitor engine is not enabled.' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: safeErrorText(err, 'Invalid JSON body.') });
        return;
      }
      const picked = pickExternalRecommendation(body);
      if (!picked) {
        writeJson(res, 400, { success: false, error: '请求体必须为 JSON 对象' });
        return;
      }
      try {
        const resRec = await policyEngine.setRecommendation(picked, { allowManualOverride: false });
        if (!resRec?.success) {
          const statusCode = resRec?.code === 'version_conflict'
            ? 409
            : (resRec?.code === 'storage_error' ? 500 : 400);
          writeJson(res, statusCode, {
            success: false,
            code: resRec?.code ?? 'invalid_recommendation',
            error: cleanRedactedText(resRec?.reason || 'Invalid recommendation.', 180),
            reason: cleanRedactedText(resRec?.reason || 'Invalid recommendation.', 180),
            currentVersion: resRec?.currentVersion ?? null,
            recommendation: resRec?.recommendation ?? null,
          });
          return;
        }
        writeJson(res, 200, {
          success: true,
          version: resRec.version ?? resRec.recommendation?.version ?? null,
          pushedToMain: false,
          pushError: null,
          recommendation: resRec.recommendation,
        });
      } catch (err) {
        writeJson(res, 500, { error: safeErrorText(err, 'Recommendation update failed.') });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/notify-main') {
      if (!policyEngine || typeof policyEngine.notifyMain !== 'function') {
        writeJson(res, 503, { error: 'Monitor engine is not enabled.' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: safeErrorText(err, 'Invalid JSON body.') });
        return;
      }
      const validated = validateNotifyMainPayload(body);
      if (!validated.ok) {
        writeJson(res, 400, { success: false, sent: false, code: 'invalid_payload', reason: validated.error, error: validated.error });
        return;
      }
      try {
        const resNotify = await policyEngine.notifyMain(validated.value);
        if (!resNotify?.success) {
          const code = resNotify?.code ?? 'notify_rejected';
          const statusCode = code === 'push_disabled'
            ? 403
            : ((code === 'cooldown' || code === 'daily_cap' || code === 'in_flight') ? 429 : 400);
          const safeReason = cleanRedactedText(resNotify?.reason || 'Notify main rejected.', 180);
          writeJson(res, statusCode, {
            success: false,
            sent: false,
            code,
            reason: safeReason,
            error: safeReason,
            ...(resNotify?.quota ? { quota: resNotify.quota } : {}),
          });
          return;
        }
        writeJson(res, 200, {
          success: true,
          sent: true,
          subject: resNotify.subject,
          eventKey: resNotify.eventKey,
          ...(resNotify.priority ? { priority: resNotify.priority } : {}),
          ...(resNotify.quota ? { quota: resNotify.quota } : {}),
        });
      } catch (err) {
        writeJson(res, 500, { error: safeErrorText(err, 'Notify main failed.') });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/intel') {
      if (!policyEngine) {
        writeJson(res, 503, { error: 'Policy engine is not enabled.' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: safeErrorText(err, 'Invalid JSON body.') });
        return;
      }
      const validated = validateIntelPayload(body);
      if (!validated.ok) {
        writeJson(res, 400, { success: false, accepted: false, applied: false, reason: validated.error, error: validated.error });
        return;
      }
      try {
        const resIntel = await policyEngine.reportIntel(validated.value);
        if (!resIntel?.success) {
          const safeReason = cleanRedactedText(resIntel?.reason || 'Invalid intel report.', 180);
          const statusCode = resIntel?.code === 'storage_error'
            ? 500
            : (INTEL_CONFLICT_REASONS.has(resIntel?.reason) ? 409 : 400);
          writeJson(res, statusCode, {
            success: false,
            accepted: false,
            applied: false,
            ...(resIntel?.code ? { code: resIntel.code } : {}),
            reason: safeReason,
            error: safeReason,
          });
          return;
        }
        if (resIntel.heartbeat === true) {
          writeJson(res, 200, {
            ok: true,
            heartbeat: true,
            provider: resIntel.provider,
            verifiedAt: resIntel.verifiedAt,
            ...(resIntel.note ? { note: resIntel.note } : {}),
          });
          return;
        }
        writeJson(res, 200, {
          success: true,
          accepted: true,
          applied: true,
          ...(typeof resIntel.eventReviewApplied === 'boolean' ? { eventReviewApplied: resIntel.eventReviewApplied } : {}),
          ...(typeof resIntel.platformActiveUpdated === 'boolean' ? { platformActiveUpdated: resIntel.platformActiveUpdated } : {}),
          policy: resIntel.policy,
        });
      } catch (err) {
        writeJson(res, 500, { error: safeErrorText(err, 'Intel report failed.') });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/intel/clear') {
      if (!policyEngine || typeof policyEngine.clearAuxIntel !== 'function') {
        writeJson(res, 503, { error: 'Monitor engine is not enabled.' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: safeErrorText(err, 'Invalid JSON body.') });
        return;
      }
      const validated = validateAndPickObject(body, INTEL_CLEAR_ALLOWED_KEYS);
      if (!validated.ok) {
        writeJson(res, 400, { success: false, error: validated.error });
        return;
      }
      try {
        const hasPlatform = Object.hasOwn(validated.value, 'platform');
        const hasProvider = Object.hasOwn(validated.value, 'provider');
        const target = hasPlatform
          ? validated.value.platform
          : (hasProvider ? validated.value.provider : 'all');
        if (typeof target !== 'string' || !['all', 'codex', 'antigravity'].includes(target.trim().toLowerCase())) {
          writeJson(res, 400, { success: false, code: 'invalid_platform', error: '无效平台参数（仅支持 all / codex / antigravity）' });
          return;
        }
        const cleared = await policyEngine.clearAuxIntel(target);
        if (!cleared?.success) {
          const statusCode = cleared?.code === 'storage_error' ? 500 : 400;
          writeJson(res, statusCode, { success: false, code: cleared?.code ?? 'invalid_platform', error: cleanRedactedText(cleared?.reason || 'Invalid provider.', 180) });
          return;
        }
        writeJson(res, 200, { success: true, cleared: cleared.cleared, monitor: cleared.monitor });
      } catch (err) {
        writeJson(res, 500, { error: safeErrorText(err, 'Intel clear failed.') });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/intel/refresh') {
      if (!policyEngine) {
        writeJson(res, 503, { error: 'Monitor engine is not enabled.' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: safeErrorText(err, 'Invalid JSON body.') });
        return;
      }
      const validated = validateAndPickObject(body, new Set());
      if (!validated.ok) {
        writeJson(res, 400, { success: false, error: validated.error });
        return;
      }
      try {
        const refreshed = await policyEngine.refreshIntel();
        const monitor = await getMonitor();
        writeJson(res, 200, {
          success: refreshed.success,
          errors: (refreshed.errors ?? []).map((e) => cleanRedactedText(e, 180)),
          policy: monitor,
          monitor,
        });
      } catch (err) {
        writeJson(res, 500, { error: safeErrorText(err, 'Intel refresh failed.') });
      }
      return;
    }

    if (pathname === '/mcp') {
      if (req.method === 'GET') {
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'POST') {
        let payload;
        try {
          payload = await readJsonBody(req);
        } catch {
          writeJson(res, 400, jsonRpcError(null, -32700, 'Parse error'), {}, { redact: false });
          return;
        }
        if (Array.isArray(payload)) {
          const replies = [];
          for (const item of payload) {
            const reply = await handleMcpMessage(item);
            if (reply !== null) replies.push(reply);
          }
          if (!replies.length) {
            res.writeHead(202);
            res.end();
            return;
          }
          writeJson(res, 200, replies, {}, { redact: false });
          return;
        }
        const reply = await handleMcpMessage(payload);
        if (reply === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        writeJson(res, 200, reply, {}, { redact: false });
        return;
      }
    }

    writeJson(res, 404, { error: 'Not found.' });
  }

  async function start() {
    if (server && boundPort) return { port: boundPort, mcpUrl: `http://127.0.0.1:${boundPort}/mcp` };
    const myGen = generation;
    const candidate = http.createServer((req, res) => {
      void handleRequest(req, res).catch((err) => {
        if (!res.headersSent) writeJson(res, 500, { error: err?.message || 'Internal error' });
      });
    });
    candidate.headersTimeout = 30_000;
    candidate.keepAliveTimeout = 15_000;

    try {
      const port = await listenOnPort(candidate, preferredPort);
      if (myGen !== generation) {
        try { candidate.closeAllConnections?.(); } catch { /* Best-effort cleanup. */ }
        try { candidate.close(); } catch { /* Best-effort cleanup. */ }
        return null;
      }
      server = candidate;
      boundPort = port;
      log(`账号轮换本地控制 API 与 MCP 已启动：http://127.0.0.1:${port}/mcp`);
      return { port, mcpUrl: `http://127.0.0.1:${port}/mcp` };
    } catch (err) {
      try { candidate.close(); } catch { /* Best-effort cleanup. */ }
      log(`无法启动本地控制 API / MCP（端口 ${preferredPort}）：${err?.code || err?.message || 'ERR'}`);
      return null;
    }
  }

  async function stop() {
    generation += 1;
    const active = server;
    server = null;
    boundPort = null;
    if (!active) return;
    await new Promise((resolve) => {
      try { active.closeAllConnections?.(); } catch { /* Node <18.2 fallback. */ }
      active.close(() => resolve());
    });
  }

  return {
    start,
    stop,
    getPort: () => boundPort,
    getStatus,
    getMonitor,
    getPolicy,
    recoverPlatform,
  };
}
