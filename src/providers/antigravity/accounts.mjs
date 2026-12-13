import { normalizedEmail } from '../../clients/cockpit-client.mjs';
import { OrcaFailure } from '../../clients/orca-cli.mjs';
import { cleanText, maskableLabel } from '../../core/switch-history.mjs';

export function parseAccountResult(result) {
  const accounts = result?.accounts;
  const active = result?.activeAccountId;
  if (!Array.isArray(accounts) || (active !== null && typeof active !== 'string') ||
    !accounts.every((item) => typeof item?.id === 'string' && item.id.length > 0 && !item.id.startsWith('-') && item.id !== 'system') ||
    new Set(accounts.map((item) => item.id)).size !== accounts.length ||
    (active !== null && !accounts.some((item) => item.id === active))) {
    throw new OrcaFailure('Orca 返回的账号数据格式不正确。');
  }
  const selectedRaw = result.selectedAccountId;
  const selectedAccountId = selectedRaw === undefined
    ? active
    : typeof selectedRaw === 'string' && accounts.some((item) => item.id === selectedRaw)
      ? selectedRaw
      : null;
  const restoresSelectionAtLaunch = result.restoresSelectionAtLaunch === true;
  const credentialEmail = result.currentAccount?.identityKnown === true
    ? normalizedEmail(result.currentAccount.email) || null : null;
  const credentialDrifted = Boolean(
    restoresSelectionAtLaunch && active && selectedAccountId && active !== selectedAccountId,
  );
  const effectiveActiveId = credentialDrifted ? selectedAccountId : active;
  const effectiveEmail = credentialDrifted
    ? normalizedEmail(accounts.find((item) => item.id === selectedAccountId)?.email) || credentialEmail
    : credentialEmail;
  let routeStatus;
  if (result.chatKeyOnAgy === true) routeStatus = 'key-or-non-personal';
  else if (result.agyAdcAuth === true) routeStatus = 'adc-auth';
  else if (result.agyInstalled === false) routeStatus = 'not-installed';
  else if (result.chatAgySignedOut === true) routeStatus = 'signed-out';
  else if (result.chatUsesAgy === true) routeStatus = 'ready';
  else if (result.chatUsesAgy === false) routeStatus = 'unsupported';
  else routeStatus = 'probing';
  const runningSessions = result.runningSessions && typeof result.runningSessions === 'object'
    ? {
        restarting: Number.isInteger(result.runningSessions.restarting) ? result.runningSessions.restarting : 0,
        notMoved: Number.isInteger(result.runningSessions.notMoved) ? result.runningSessions.notMoved : 0,
        fresh: Number.isInteger(result.runningSessions.fresh) ? result.runningSessions.fresh : 0,
      }
    : null;
  return {
    accounts: accounts.map(({ id, email, usage }) => ({ id, email: cleanText(email) || null, usage })),
    activeAccountId: effectiveActiveId,
    selectedAccountId,
    credentialAccountId: active,
    credentialEmail,
    credentialDrifted,
    restoresSelectionAtLaunch,
    currentEmail: effectiveEmail,
    currentUnread: result.currentAccount?.unread === true,
    tokenExpired: Number.isFinite(result.currentAccount?.expiredAt),
    cannotRefresh: result.currentAccount?.cannotRefresh === true,
    chatUsesAgy: result.chatUsesAgy === true && result.chatKeyOnAgy !== true,
    chatHostUsesAgy: result.chatUsesAgy === true,
    chatKeyOnAgy: result.chatKeyOnAgy === true,
    agyAdcAuth: result.agyAdcAuth === true,
    routeStatus,
    runningSessions,
  };
}

export function withOrcaIdentity(cockpit, orca) {
  const unique = new Map();
  const orcaCounts = new Map();
  const orcaLabels = new Map();
  for (const { id, email } of orca?.accounts ?? []) {
    const key = normalizedEmail(email);
    orcaLabels.set(id, key || null);
    if (key) {
      orcaCounts.set(key, (orcaCounts.get(key) ?? 0) + 1);
      unique.set(key, unique.has(key) ? null : id);
    }
  }
  const counts = new Map();
  for (const { email } of cockpit.accounts) if (email) counts.set(email, (counts.get(email) ?? 0) + 1);
  const useSelectedAsActive = Boolean(orca?.restoresSelectionAtLaunch && orca?.selectedAccountId);
  const accounts = cockpit.accounts.map((account) => {
    let unswitchableReason = null;
    if (!orca) unswitchableReason = 'orca_unavailable';
    else if (!account.email) unswitchableReason = 'missing_email';
    else if (counts.get(account.email) > 1) unswitchableReason = 'duplicate_cockpit';
    else if ((orcaCounts.get(account.email) ?? 0) > 1) unswitchableReason = 'duplicate_orca';
    else if (!unique.get(account.email)) unswitchableReason = 'not_in_orca';
    const orcaId = unswitchableReason === null ? unique.get(account.email) ?? null : null;
    const selected = unswitchableReason === null && orcaId !== null && orcaId === orca?.selectedAccountId;
    const active = useSelectedAsActive
      ? selected
      : (unswitchableReason === null && account.email === orca?.currentEmail);
    return { ...account, active, selected, orcaId, switchable: Boolean(orcaId), unswitchableReason };
  });
  const activeAccountId = accounts.find(({ active }) => active)?.id ?? null;
  const orcaActiveId = orca?.activeAccountId ?? null;
  const orcaSelectedId = orca?.selectedAccountId ?? null;
  const orcaCredentialId = orca?.credentialAccountId ?? orcaActiveId;
  const orcaCredentialEmail = orca?.credentialEmail ?? (orcaCredentialId ? orcaLabels.get(orcaCredentialId) ?? null : null);
  const restoresSelectionAtLaunch = orca?.restoresSelectionAtLaunch === true;
  const credentialDrifted = Boolean(
    restoresSelectionAtLaunch && orcaCredentialId && orcaSelectedId && orcaCredentialId !== orcaSelectedId,
  );
  return {
    accounts,
    activeAccountId,
    selectedAccountId: accounts.find(({ selected }) => selected)?.id ?? null,
    orcaAvailable: Boolean(orca),
    orcaActiveId,
    orcaSelectedId,
    orcaCredentialId,
    orcaCredentialEmail,
    restoresSelectionAtLaunch,
    credentialDrifted,
    orcaActiveEmail: orca?.currentEmail ?? (orcaActiveId ? orcaLabels.get(orcaActiveId) ?? null : null),
    orcaSelectedEmail: orcaSelectedId ? orcaLabels.get(orcaSelectedId) ?? null : null,
    selectionMismatch: Boolean(!restoresSelectionAtLaunch && orcaActiveId && orcaSelectedId !== orcaActiveId),
    currentUnread: orca?.currentUnread === true,
    tokenExpired: orca?.tokenExpired === true,
    cannotRefresh: orca?.cannotRefresh === true,
    chatUsesAgy: orca?.chatUsesAgy === true,
    chatHostUsesAgy: orca?.chatHostUsesAgy === true,
    chatKeyOnAgy: orca?.chatKeyOnAgy === true,
    agyAdcAuth: orca?.agyAdcAuth === true,
    routeStatus: orca?.routeStatus ?? null,
    identityUnavailable: !activeAccountId,
  };
}

export function buildSyncIssue(raw, source, masked) {
  if (!raw) return null;
  const activeId = source === 'cockpit' ? raw.orcaActiveId : raw.activeAccountId;
  const selectedId = source === 'cockpit' ? raw.orcaSelectedId : raw.selectedAccountId;
  const activeEmail = source === 'cockpit' ? raw.orcaActiveEmail : raw.currentEmail;
  const selectedEmail = source === 'cockpit'
    ? raw.orcaSelectedEmail
    : raw.accounts.find((account) => account.id === selectedId)?.email ?? null;
  if (raw.restoresSelectionAtLaunch && raw.credentialDrifted && selectedId) {
    const credEmail = source === 'cockpit' ? raw.orcaCredentialEmail : raw.credentialEmail;
    return {
      kind: 'windows_credential_drift',
      canSync: true,
      targetId: selectedId,
      activeLabel: maskableLabel(masked, credEmail, '驻留旧进程账号'),
      selectedLabel: maskableLabel(masked, selectedEmail, 'Orca 当前选中账号'),
    };
  }
  if (activeId && selectedId !== activeId) {
    return {
      kind: 'orca_desynced',
      canSync: true,
      activeId,
      activeLabel: maskableLabel(masked, activeEmail, '本机当前账号'),
      selectedLabel: maskableLabel(masked, selectedEmail, 'Orca 原选中账号'),
    };
  }
  if ((source !== 'cockpit' || raw.orcaAvailable) && !activeId && activeEmail) {
    return {
      kind: 'active_not_in_orca',
      canSync: false,
      activeLabel: maskableLabel(masked, activeEmail, '当前登录账号'),
    };
  }
  if (raw.tokenExpired && raw.cannotRefresh) {
    return {
      kind: 'token_expired',
      canSync: false,
      activeLabel: maskableLabel(masked, activeEmail, '当前登录账号'),
    };
  }
  if (source === 'cockpit' && raw.orcaAvailable && raw.identityUnavailable && activeEmail) {
    return {
      kind: 'active_not_in_cockpit',
      canSync: false,
      activeLabel: maskableLabel(masked, activeEmail, '本机当前账号'),
    };
  }
  return null;
}

export function routePausePolicy(routeStatus) {
  switch (routeStatus) {
    case 'key-or-non-personal':
      return '未确认本机聊天使用这组账号（Orca 当前为 API 密钥或非 Google 个人登录），自动轮换暂停';
    case 'adc-auth':
      return '未确认本机聊天使用这组账号（检测到 AGY_ADC_AUTH，当前走 gcloud 认证），自动轮换暂停';
    case 'signed-out':
      return '未确认本机聊天使用这组账号（本机 agy 尚未登录），自动轮换暂停';
    case 'not-installed':
      return '未确认本机聊天使用这组账号（未检测到 agy CLI），自动轮换暂停';
    case 'probing':
      return '未确认本机聊天使用这组账号（Orca 正在探测 agy 状态，稍后自动重试），自动轮换暂停';
    default:
      return '未确认本机聊天使用这组账号，自动轮换暂停';
  }
}

export function routeSummaryText(routeStatus, source, raw, providerMode) {
  if (!raw) return null;
  if (providerMode === 'api') return 'API 保底模式（使用 GEMINI_API_KEY，不消耗账号池额度）';
  if (source === 'cockpit' && !raw.orcaAvailable) return '未连接到 Orca，仅展示 Cockpit 额度';
  switch (routeStatus) {
    case 'ready': return 'Google 账户 · agy 聊天与终端可跟随切号';
    case 'probing': return 'Orca 正在冷探测 agy 聊天状态（冷启动可能需数秒）';
    case 'key-or-non-personal': return 'Orca 当前使用 API 密钥或非个人 Google 登录';
    case 'adc-auth': return '本机设置了 AGY_ADC_AUTH，agy 当前走 gcloud 认证';
    case 'signed-out': return '本机 agy 尚未登录';
    case 'not-installed': return '未检测到 agy CLI';
    case 'unsupported': return 'Orca 暂未确认聊天后端（可能刚切号探针缓存未过期）';
    default: return null;
  }
}

export function formatSwitchOutcome(targetLabel, selection) {
  const sessions = selection?.runningSessions;
  const parts = [`已切换至 ${targetLabel}。空闲聊天会在下次发消息（如“继续”）时自动以新账号恢复对话`];
  if (sessions?.restarting > 0) parts.push(`已安排重启 ${sessions.restarting} 个终端会话`);
  if (sessions?.notMoved > 0) parts.push(`另有 ${sessions.notMoved} 个终端保持原账号`);
  return `${parts.join('；')}。`;
}
