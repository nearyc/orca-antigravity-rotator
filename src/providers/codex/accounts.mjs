import { normalizedEmail } from '../../clients/cockpit-client.mjs';
import { OrcaFailure } from '../../clients/orca-cli.mjs';
import { cleanText } from '../../core/switch-history.mjs';

const HOST_SYSTEM_DEFAULT_ID = 'codex-system-default';

export function isCodexApiKeyAccount(account) {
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

export function annotateCodexManagedAccounts(accounts, localAccess, cockpitManaged) {
  const poolIds = new Set(Array.isArray(localAccess?.accountIds) ? localAccess.accountIds : []);
  return (Array.isArray(accounts) ? accounts : []).map((account) => {
    const isApiKeyAccount = isCodexApiKeyAccount(account);
    const inApiPool = Boolean(account?.id && poolIds.has(account.id));
    const tags = Array.isArray(account?.tags) ? account.tags : [];
    return {
      ...account,
      inApiPool,
      isApiKeyAccount,
      tags,
      cockpitManaged: Boolean(cockpitManaged),
    };
  });
}

function normalizeWindow(rawWindow, fallbackMinutes) {
  if (!rawWindow || typeof rawWindow !== 'object') return null;
  if (!Number.isFinite(rawWindow.usedPercent) || rawWindow.usedPercent < 0 || rawWindow.usedPercent > 100) return null;
  const windowMinutes = Number.isFinite(rawWindow.windowMinutes) && rawWindow.windowMinutes > 0
    ? rawWindow.windowMinutes
    : fallbackMinutes;
  const resetsAt = Number.isFinite(rawWindow.resetsAt) && rawWindow.resetsAt > 0 ? rawWindow.resetsAt : null;
  return { usedPercent: rawWindow.usedPercent, windowMinutes, resetsAt };
}

function normalizeResetCredits(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Number.isFinite(raw.availableCount)) return null;
  return {
    availableCount: Math.max(0, Math.round(raw.availableCount)),
    nextExpiresAt: Number.isFinite(raw.nextExpiresAt) && raw.nextExpiresAt > 0 ? raw.nextExpiresAt : null,
  };
}

function normalizeOrcaRateLimit(rl) {
  if (!rl || typeof rl !== 'object') return null;
  const updatedAt = Number.isFinite(rl.updatedAt) && rl.updatedAt > 0 ? rl.updatedAt : null;
  const session = normalizeWindow(rl.session, 300);
  const weekly = normalizeWindow(rl.weekly, 10080);
  const monthly = normalizeWindow(rl.monthly, 43_200);
  const status = rl.status === 'ok' ? 'ok' : rl.status === 'unavailable' ? 'unavailable' : 'error';
  return {
    status,
    updatedAt,
    session,
    weekly,
    monthly,
    planType: cleanText(rl.planType) || null,
    resetCredits: normalizeResetCredits(rl.rateLimitResetCredits),
    error: cleanText(rl.error) || null,
    failureKind: cleanText(rl.usageMetadata?.failureKind) || null,
  };
}

function pickFresherUsage(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  if (a.status === 'ok' && b.status !== 'ok') return a;
  if (b.status === 'ok' && a.status !== 'ok') return b;
  return (b.updatedAt ?? 0) > (a.updatedAt ?? 0) ? b : a;
}

export function buildCodexIdentityKey({ providerAccountId, workspaceAccountId, email, workspaceLabel, id }) {
  const pid = cleanText(providerAccountId);
  const wid = cleanText(workspaceAccountId);
  if (pid) return wid && wid !== pid ? `provider:${pid}:${wid}` : `provider:${pid}`;
  const mail = normalizedEmail(email);
  const ws = cleanText(workspaceLabel).toLowerCase();
  if (mail) return ws ? `email:${mail}:${ws}` : `email:${mail}`;
  return `id:${id}`;
}

function findMatchingHostAccountForSystemDefault(hostAccounts, sys) {
  if (!sys || sys.authKind !== 'oauth') return null;
  const sysPid = cleanText(sys.providerAccountId);
  const sysWs = cleanText(sys.workspaceLabel).toLowerCase();
  if (sysPid) {
    const byPid = hostAccounts.filter((item) => cleanText(item.providerAccountId) === sysPid);
    if (byPid.length === 1) return byPid[0];
    if (byPid.length > 1 && sysWs) {
      const byWs = byPid.filter((item) => cleanText(item.workspaceLabel).toLowerCase() === sysWs);
      if (byWs.length === 1) return byWs[0];
    }
  }
  const sysEmail = normalizedEmail(sys.email);
  if (sysEmail) {
    const byEmail = hostAccounts.filter((item) => normalizedEmail(item.email) === sysEmail);
    if (byEmail.length === 1) {
      const targetWs = cleanText(byEmail[0].workspaceLabel).toLowerCase();
      if (!sysWs || !targetWs || sysWs === targetWs) return byEmail[0];
    } else if (byEmail.length > 1 && sysWs) {
      const byWs = byEmail.filter((item) => cleanText(item.workspaceLabel).toLowerCase() === sysWs);
      if (byWs.length === 1) return byWs[0];
    }
  }
  return null;
}

function parseCodexStateObject(codex) {
  if (!codex || typeof codex !== 'object' || !Array.isArray(codex.accounts)) {
    throw new OrcaFailure('Orca 返回的 Codex 账号数据格式不正确。');
  }
  const rawActiveHost = codex.activeAccountIdsByRuntime && typeof codex.activeAccountIdsByRuntime === 'object'
    ? codex.activeAccountIdsByRuntime.host
    : codex.activeAccountId;
  if (rawActiveHost !== null && rawActiveHost !== undefined && typeof rawActiveHost !== 'string') {
    throw new OrcaFailure('Orca 返回的 Codex 激活账号字段不正确。');
  }
  const accounts = codex.accounts;
  if (!accounts.every((item) => typeof item?.id === 'string' && item.id.length > 0 && !item.id.startsWith('-') && item.id !== 'system') ||
    new Set(accounts.map((item) => item.id)).size !== accounts.length) {
    throw new OrcaFailure('Orca 返回的 Codex 账号列表包含无效或重复 ID。');
  }
  const hostAccounts = accounts.filter((item) => item.managedHomeRuntime !== 'wsl');
  const wslCount = accounts.length - hostAccounts.length;
  const activeHostId = typeof rawActiveHost === 'string' && hostAccounts.some((item) => item.id === rawActiveHost)
    ? rawActiveHost
    : null;
  const sysRaw = codex.systemDefault && typeof codex.systemDefault === 'object' ? codex.systemDefault : null;
  const systemDefault = sysRaw
    ? {
        hasAuth: sysRaw.hasAuth === true,
        authKind: sysRaw.authKind === 'oauth' || sysRaw.authKind === 'api-key' ? sysRaw.authKind : 'none',
        email: cleanText(sysRaw.email) || null,
        providerAccountId: cleanText(sysRaw.providerAccountId) || null,
        workspaceLabel: cleanText(sysRaw.workspaceLabel) || null,
      }
    : null;
  return { hostAccounts, wslCount, activeHostId, systemDefault };
}

export function parseCodexSelectResult(result) {
  const codex = result?.codex ?? result;
  return parseCodexStateObject(codex);
}

export function parseCodexOrcaSnapshot(result) {
  const codex = result?.codex;
  const { hostAccounts, wslCount, activeHostId, systemDefault } = parseCodexStateObject(codex);
  const rl = result?.rateLimits && typeof result.rateLimits === 'object' ? result.rateLimits : null;
  const activeReading = rl?.codex && rl.codex?.usageMetadata?.readingAccount?.runtime !== 'wsl'
    ? normalizeOrcaRateLimit(rl.codex)
    : null;

  const usageById = new Map();
  let systemUsage = null;
  if (activeReading) {
    if (activeHostId) usageById.set(activeHostId, activeReading);
    else systemUsage = activeReading;
  }
  if (Array.isArray(rl?.inactiveCodexAccounts)) {
    for (const entry of rl.inactiveCodexAccounts) {
      if (!entry || typeof entry.accountId !== 'string') continue;
      const parsed = normalizeOrcaRateLimit(entry.rateLimits);
      if (!parsed) continue;
      if (entry.accountId === HOST_SYSTEM_DEFAULT_ID) {
        systemUsage = pickFresherUsage(systemUsage, parsed);
      } else {
        usageById.set(entry.accountId, pickFresherUsage(usageById.get(entry.accountId), parsed));
      }
    }
  }

  const duplicateHost = findMatchingHostAccountForSystemDefault(hostAccounts, systemDefault);
  const accounts = hostAccounts.map((item) => {
    const isDup = Boolean(duplicateHost && duplicateHost.id === item.id);
    const mergedUsage = isDup ? pickFresherUsage(usageById.get(item.id), systemUsage) : (usageById.get(item.id) ?? null);
    const planType = mergedUsage?.planType ?? null;
    const resetCredits = mergedUsage?.resetCredits ?? null;
    return {
      id: item.id,
      orcaId: item.id,
      orcaAccountArg: item.id,
      email: cleanText(item.email) || null,
      displayName: cleanText(item.displayName) || null,
      providerAccountId: cleanText(item.providerAccountId) || null,
      workspaceLabel: cleanText(item.workspaceLabel) || null,
      workspaceAccountId: cleanText(item.workspaceAccountId) || null,
      identityKey: buildCodexIdentityKey(item),
      planType,
      resetCredits,
      isSystemDefault: false,
      activeViaSystemDefault: isDup && activeHostId === null,
      switchable: true,
      unswitchableReason: null,
      isApiKeyAccount: false,
      tags: [],
      usage: mergedUsage,
    };
  });

  let activeAccountId = activeHostId;
  let runningOnSystemApiKey = false;
  if (activeHostId === null) {
    if (duplicateHost) {
      activeAccountId = duplicateHost.id;
    } else if (systemDefault?.authKind === 'oauth') {
      accounts.unshift({
        id: 'system',
        orcaId: 'system',
        orcaAccountArg: 'system',
        email: systemDefault.email,
        displayName: null,
        providerAccountId: systemDefault.providerAccountId,
        workspaceLabel: systemDefault.workspaceLabel,
        workspaceAccountId: null,
        identityKey: buildCodexIdentityKey({ ...systemDefault, id: 'system' }),
        planType: systemUsage?.planType ?? null,
        resetCredits: systemUsage?.resetCredits ?? null,
        isSystemDefault: true,
        activeViaSystemDefault: true,
        switchable: true,
        unswitchableReason: null,
        usage: systemUsage,
      });
      activeAccountId = 'system';
    } else if (systemDefault?.authKind === 'api-key') {
      runningOnSystemApiKey = true;
    }
  } else if (systemDefault?.authKind === 'oauth' && !duplicateHost) {
    accounts.push({
      id: 'system',
      orcaId: 'system',
      orcaAccountArg: 'system',
      email: systemDefault.email,
      displayName: null,
      providerAccountId: systemDefault.providerAccountId,
      workspaceLabel: systemDefault.workspaceLabel,
      workspaceAccountId: null,
      identityKey: buildCodexIdentityKey({ ...systemDefault, id: 'system' }),
      planType: systemUsage?.planType ?? null,
      resetCredits: systemUsage?.resetCredits ?? null,
      isSystemDefault: true,
      activeViaSystemDefault: false,
      switchable: true,
      unswitchableReason: null,
      usage: systemUsage,
    });
  }

  const latestQuotaUpdatedAt = accounts.reduce(
    (max, item) => (Number.isFinite(item.usage?.updatedAt) && item.usage.updatedAt > max ? item.usage.updatedAt : max),
    0,
  ) || null;
  const anyOkOAuthUsage = accounts.some((item) => item.usage?.status === 'ok');
  const orcaOAuthUsageBlocked = Boolean(
    !anyOkOAuthUsage && (
      activeReading?.failureKind === 'usage-unavailable' ||
      systemDefault?.authKind === 'api-key'
    ),
  );

  return {
    accounts,
    activeAccountId,
    rawActiveHostId: activeHostId,
    systemDefault,
    systemDefaultDuplicateOf: duplicateHost?.id ?? null,
    systemDefaultApiKey: systemDefault?.authKind === 'api-key',
    runningOnSystemApiKey,
    wslCount,
    orcaAvailable: true,
    latestQuotaUpdatedAt,
    orcaOAuthUsageBlocked,
    identityUnavailable: activeAccountId === null && !runningOnSystemApiKey,
  };
}

export function withCodexOrcaIdentity(cockpit, orca) {
  const orcaManaged = (orca?.accounts ?? []).filter((item) => !item.isSystemDefault);
  const orcaSystemOAuth = (orca?.accounts ?? []).find((item) => item.isSystemDefault) ?? null;

  const cockpitEmailCounts = new Map();
  for (const acc of cockpit.accounts) {
    if (acc.email) cockpitEmailCounts.set(acc.email, (cockpitEmailCounts.get(acc.email) ?? 0) + 1);
  }
  const orcaEmailGroups = new Map();
  for (const acc of orcaManaged) {
    const mail = normalizedEmail(acc.email);
    if (!mail) continue;
    const list = orcaEmailGroups.get(mail) ?? [];
    list.push(acc);
    orcaEmailGroups.set(mail, list);
  }

  const accounts = cockpit.accounts.map((account) => {
    const mail = normalizedEmail(account.email);
    const ws = cleanText(account.workspaceLabel).toLowerCase();
    let matchedOrca = null;
    let unswitchableReason = null;

    const isApiKeyAccount = isCodexApiKeyAccount(account);

    if (isApiKeyAccount) {
      unswitchableReason = 'api_key_account';
    } else if (!orca) {
      unswitchableReason = 'orca_unavailable';
    } else if (!mail) {
      unswitchableReason = 'missing_email';
    } else {
      const orcaCandidates = orcaEmailGroups.get(mail) ?? [];
      const cockpitSameEmail = cockpit.accounts.filter((item) => normalizedEmail(item.email) === mail && !item.usage?.isApiKeyAccount);
      if (orcaCandidates.length === 0) {
        if (orcaSystemOAuth && normalizedEmail(orcaSystemOAuth.email) === mail && cockpitSameEmail.length === 1) {
          matchedOrca = orcaSystemOAuth;
        } else {
          unswitchableReason = 'not_in_orca';
        }
      } else if (orcaCandidates.length === 1 && cockpitSameEmail.length === 1) {
        const candidateWs = cleanText(orcaCandidates[0].workspaceLabel).toLowerCase();
        if (ws && candidateWs && ws !== candidateWs) {
          unswitchableReason = 'ambiguous_workspace';
        } else {
          matchedOrca = orcaCandidates[0];
        }
      } else if (ws) {
        const orcaWsMatches = orcaCandidates.filter((item) => cleanText(item.workspaceLabel).toLowerCase() === ws);
        const cockpitWsMatches = cockpitSameEmail.filter((item) => cleanText(item.workspaceLabel).toLowerCase() === ws);
        if (orcaWsMatches.length === 1 && cockpitWsMatches.length === 1) {
          matchedOrca = orcaWsMatches[0];
        } else {
          unswitchableReason = 'ambiguous_workspace';
        }
      } else {
        unswitchableReason = (cockpitEmailCounts.get(mail) ?? 0) > 1 ? 'duplicate_cockpit' : 'ambiguous_workspace';
      }
    }

    const orcaId = matchedOrca?.orcaId ?? null;
    const orcaAccountArg = matchedOrca?.orcaAccountArg ?? null;
    const active = Boolean(matchedOrca && orca && matchedOrca.id === orca.activeAccountId);
    const activeViaSystemDefault = Boolean(active && matchedOrca?.activeViaSystemDefault);
    const cockpitCredits = account.usage?.resetCredits ?? null;
    const orcaCredits = matchedOrca?.resetCredits ?? null;
    let resetCredits = cockpitCredits ?? orcaCredits;
    if (cockpitCredits && orcaCredits && cockpitCredits.availableCount > 0 &&
      !Number.isFinite(cockpitCredits.nextExpiresAt) && Number.isFinite(orcaCredits.nextExpiresAt)) {
      resetCredits = { ...cockpitCredits, nextExpiresAt: orcaCredits.nextExpiresAt };
    }
    return {
      ...account,
      orcaId,
      orcaAccountArg,
      displayName: matchedOrca?.displayName ?? null,
      providerAccountId: matchedOrca?.providerAccountId ?? null,
      workspaceLabel: account.workspaceLabel || matchedOrca?.workspaceLabel || null,
      workspaceAccountId: matchedOrca?.workspaceAccountId ?? null,
      identityKey: buildCodexIdentityKey({
        providerAccountId: matchedOrca?.providerAccountId,
        workspaceAccountId: matchedOrca?.workspaceAccountId,
        email: account.email,
        workspaceLabel: account.workspaceLabel || matchedOrca?.workspaceLabel,
        id: account.id,
      }),
      planType: account.planType || matchedOrca?.planType || null,
      tags: Array.isArray(account.tags) ? account.tags : [],
      isApiKeyAccount,
      resetCredits,
      isSystemDefault: Boolean(matchedOrca?.isSystemDefault),
      active,
      activeViaSystemDefault,
      switchable: Boolean(orcaAccountArg),
      unswitchableReason,
    };
  });

  const activeAccountId = accounts.find((item) => item.active)?.id ?? null;
  const latestQuotaUpdatedAt = accounts.reduce(
    (max, item) => (Number.isFinite(item.usage?.updatedAt) && item.usage.updatedAt > max ? item.usage.updatedAt : max),
    0,
  ) || null;

  return {
    accounts,
    activeAccountId,
    rawActiveHostId: orca?.rawActiveHostId ?? null,
    systemDefault: orca?.systemDefault ?? null,
    systemDefaultDuplicateOf: orca?.systemDefaultDuplicateOf ?? null,
    systemDefaultApiKey: Boolean(orca?.systemDefaultApiKey),
    runningOnSystemApiKey: Boolean(orca?.runningOnSystemApiKey),
    wslCount: orca?.wslCount ?? 0,
    orcaAvailable: Boolean(orca),
    latestQuotaUpdatedAt,
    orcaOAuthUsageBlocked: false,
    identityUnavailable: activeAccountId === null && !orca?.runningOnSystemApiKey,
  };
}
