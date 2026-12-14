import {
  captureDshSnapshot,
  DEFAULT_SOURCE_PROFILE,
  DEFAULT_SYNC_SCOPES,
  defaultDshProfilesDir,
  deleteDshModel,
  executeDshSync,
  normalizeSyncScopes,
  planDshSync,
  probeDshModel,
  readDshProfileSnapshot,
  restoreDshSnapshot,
  setDshDefaultModel,
  toggleDshModel,
  updateDshQuickSettings,
  upsertDshModel,
} from './profiles.mjs';

const STORAGE_DISABLED_MODELS = 'dsh.disabledModels';
const STORAGE_AUTO_SYNC = 'dsh.autoSyncProfiles';
const STORAGE_SOURCE_PROFILE = 'dsh.sourceProfile';
const STORAGE_SNAPSHOTS = 'dsh.snapshots';
const MAX_SNAPSHOTS = 10;

export function createDeepSeekController(orca, {
  profilesDir = undefined,
  env = process.env,
  now = Date.now,
  fetchFn = globalThis.fetch,
} = {}) {
  const dir = profilesDir ?? defaultDshProfilesDir(env);
  let disabledModels = null;
  let autoSync = false;
  let sourceProfile = DEFAULT_SOURCE_PROFILE;
  let snapshots = [];
  let probeResults = {};
  let state = null;
  let notice = null;
  let lastError = null;
  let busy = false;
  let refreshSeq = 0;

  async function ensurePrefsLoaded() {
    if (disabledModels !== null) return;
    const savedDisabled = await orca.storage.get(STORAGE_DISABLED_MODELS).catch(() => null);
    if (disabledModels === null) {
      disabledModels = savedDisabled && typeof savedDisabled === 'object' ? savedDisabled : {};
    }
    const savedAutoSync = await orca.storage.get(STORAGE_AUTO_SYNC).catch(() => null);
    autoSync = savedAutoSync === true;
    const savedSource = await orca.storage.get(STORAGE_SOURCE_PROFILE).catch(() => null);
    if (typeof savedSource === 'string' && savedSource.trim()) {
      sourceProfile = savedSource.trim();
    }
    const savedSnaps = await orca.storage.get(STORAGE_SNAPSHOTS).catch(() => null);
    snapshots = Array.isArray(savedSnaps) ? savedSnaps.slice(0, MAX_SNAPSHOTS) : [];
  }

  async function recordSnapshot(reason, profileNames = null) {
    try {
      const snap = await captureDshSnapshot({
        profilesDir: dir,
        reason,
        sourceProfile,
        profileNames,
        now,
      });
      snapshots = [snap, ...snapshots].slice(0, MAX_SNAPSHOTS);
      await orca.storage.set(STORAGE_SNAPSHOTS, snapshots);
    } catch { /* Snapshot failure should not block config edits. */ }
  }

  function snapshot() {
    return {
      ...(state ?? {
        profilesDir: dir,
        profiles: [],
        sourceProfile,
        defaultModel: null,
        quickSettings: {
          agentTeamEnabled: false,
          agentTeamMaxTasks: 256,
          permissionPreset: '',
          reasoningEffort: '',
          availableEfforts: [],
        },
        providers: [],
        enabledCount: 0,
        totalCount: 0,
        extensions: [],
        targets: [],
        allInSync: true,
      }),
      snapshots: snapshots.map((s) => ({
        id: s.id,
        createdAt: s.createdAt,
        reason: s.reason,
        sourceProfile: s.sourceProfile,
        profiles: s.profiles ?? Object.keys(s.files ?? {}),
      })),
      probeResults,
      autoSync,
      busy,
      notice,
      error: lastError,
      updatedAt: now(),
    };
  }

  function emit() {
    orca.panels.post?.('deepseek.changed', snapshot());
  }

  async function refresh() {
    await ensurePrefsLoaded();
    const seq = ++refreshSeq;
    const targetSource = sourceProfile;
    try {
      const nextState = await readDshProfileSnapshot({ profilesDir: dir, sourceProfile: targetSource, disabledModels, env });
      if (seq !== refreshSeq) return snapshot();
      state = nextState;
      sourceProfile = nextState.sourceProfile;
      lastError = null;
    } catch (err) {
      if (seq !== refreshSeq) return snapshot();
      lastError = err?.message || String(err);
    }
    emit();
    return snapshot();
  }

  async function read() {
    if (!state) return refresh();
    return snapshot();
  }

  async function maybeAutoSync() {
    if (!autoSync) return '';
    const syncRes = await executeDshSync({ profilesDir: dir, sourceProfile, installDeps: false });
    const updated = syncRes.results.filter((r) => r.patchUpdated || r.pkgUpdated || r.extraUpdated > 0).length;
    return updated > 0 ? `，并已自动同步至 ${updated} 个 Profile` : '';
  }

  async function toggleModel(providerId, modelId, enabled) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      await recordSnapshot(`${enabled ? '启用' : '关闭'}模型 ${modelId}`, autoSync ? null : [sourceProfile]);
      const res = await toggleDshModel({
        profilesDir: dir,
        sourceProfile,
        disabledModels,
        providerId,
        modelId,
        enabled: Boolean(enabled),
      });
      disabledModels = res.disabledModels;
      await orca.storage.set(STORAGE_DISABLED_MODELS, disabledModels);
      const syncMsg = await maybeAutoSync();
      notice = `已${enabled ? '启用' : '关闭'}模型 ${modelId}${syncMsg}`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function saveModel({ providerId, originalId = null, model } = {}) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      const label = originalId ? `编辑模型 ${originalId}` : `新增模型 ${model?.id || ''}`;
      await recordSnapshot(label, autoSync ? null : [sourceProfile]);
      const res = await upsertDshModel({
        profilesDir: dir,
        sourceProfile,
        disabledModels,
        providerId,
        originalId,
        model,
      });
      disabledModels = res.disabledModels;
      await orca.storage.set(STORAGE_DISABLED_MODELS, disabledModels);
      const syncMsg = await maybeAutoSync();
      notice = `${originalId ? '已更新' : '已新增'}模型 ${res.model.id}${syncMsg}`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function removeModel(providerId, modelId) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      await recordSnapshot(`删除模型 ${modelId}`, autoSync ? null : [sourceProfile]);
      const res = await deleteDshModel({
        profilesDir: dir,
        sourceProfile,
        disabledModels,
        providerId,
        modelId,
      });
      disabledModels = res.disabledModels;
      await orca.storage.set(STORAGE_DISABLED_MODELS, disabledModels);
      delete probeResults[`${providerId}/${modelId}`];
      const syncMsg = await maybeAutoSync();
      notice = `已删除模型 ${modelId}${syncMsg}`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function probeModel(providerId, modelId) {
    await ensurePrefsLoaded();
    const key = `${providerId}/${modelId}`;
    probeResults = { ...probeResults, [key]: { pending: true, at: now() } };
    emit();
    try {
      const res = await probeDshModel({
        profilesDir: dir,
        sourceProfile,
        providerId,
        modelId,
        env,
        fetchFn,
      });
      probeResults = { ...probeResults, [key]: { ...res, pending: false, at: now() } };
      notice = res.ok
        ? `测活通过：${modelId}（${res.latencyMs}ms）`
        : `测活失败：${modelId}（${res.detail}）`;
    } catch (err) {
      const detail = err?.message || String(err);
      probeResults = { ...probeResults, [key]: { ok: false, pending: false, status: 0, latencyMs: 0, detail, at: now() } };
      notice = `测活失败：${modelId}（${detail}）`;
    }
    emit();
    return snapshot();
  }

  async function setDefaultModel(providerId, modelId, reasoningEffort) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      await recordSnapshot(`切换默认模型为 ${modelId}`, autoSync ? null : [sourceProfile]);
      await setDshDefaultModel({ profilesDir: dir, sourceProfile, providerId, modelId, reasoningEffort });
      const syncMsg = await maybeAutoSync();
      notice = `已将默认模型设为 ${providerId}/${modelId}${syncMsg}`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function updateQuickSettings(input = {}) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      await recordSnapshot(`更新 ${sourceProfile} 快捷特性`, autoSync ? null : [sourceProfile]);
      await updateDshQuickSettings({
        profilesDir: dir,
        sourceProfile,
        agentTeamEnabled: input.agentTeamEnabled,
        agentTeamMaxTasks: input.agentTeamMaxTasks,
        permissionPreset: input.permissionPreset,
        reasoningEffort: input.reasoningEffort,
      });
      const syncMsg = await maybeAutoSync();
      notice = `已更新 ${sourceProfile} 特性配置${syncMsg}`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function previewSync(input = {}) {
    await ensurePrefsLoaded();
    const scopes = normalizeSyncScopes(input?.scopes ?? DEFAULT_SYNC_SCOPES);
    const plan = await planDshSync({ profilesDir: dir, sourceProfile, scopes });
    return {
      sourceProfile: plan.sourceProfile,
      scopes: plan.scopes,
      targets: plan.targets.map((t) => ({
        name: t.name,
        inSync: t.inSync,
        patchChanged: t.patchChanged,
        pkgChanged: t.pkgChanged,
        extraChangedCount: t.extraChangedCount,
        diff: t.diff,
      })),
    };
  }

  async function syncAll({ installDeps = true, scopes = DEFAULT_SYNC_SCOPES } = {}) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      await recordSnapshot(`同步 ${sourceProfile} 到其他 Profile`);
      const res = await executeDshSync({ profilesDir: dir, sourceProfile, scopes, installDeps });
      const changed = res.results.filter((r) => r.patchUpdated || r.pkgUpdated || r.extraUpdated > 0);
      const failedInstalls = res.results.filter((r) => r.installStatus === 'failed');
      if (failedInstalls.length > 0) {
        notice = `已同步配置到 ${res.results.length} 个 Profile（${changed.length} 个有更新），但 ${failedInstalls.map((f) => f.name).join(', ')} 依赖安装失败：${failedInstalls[0].installError}`;
      } else if (changed.length === 0) {
        notice = `所选范围内所有 ${res.results.length} 个 Profile 已与 ${res.sourceProfile} 保持一致。`;
      } else {
        notice = `已将 ${res.sourceProfile} 配置同步到 ${changed.map((c) => c.name).join('、')}（共 ${changed.length} 个更新）。`;
      }
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function restoreSnapshot(snapshotId) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    const target = snapshots.find((s) => s.id === snapshotId);
    if (!target) {
      lastError = '未找到目标快照。';
      emit();
      return snapshot();
    }
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      await recordSnapshot(`回滚前自动备份（将还原：${target.reason}）`);
      const res = await restoreDshSnapshot({ profilesDir: dir, snapshot: target });
      notice = `已还原快照「${target.reason}」（恢复 ${res.restored.join('、')}）`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function setPreferences(input = {}) {
    await ensurePrefsLoaded();
    let changedSource = false;
    if (typeof input.sourceProfile === 'string' && input.sourceProfile.trim()) {
      const nextSource = input.sourceProfile.trim();
      if (nextSource !== sourceProfile) {
        sourceProfile = nextSource;
        await orca.storage.set(STORAGE_SOURCE_PROFILE, sourceProfile);
        notice = `已将模板 Profile 切换为 ${sourceProfile}`;
        changedSource = true;
      }
    }
    if (typeof input.autoSync === 'boolean') {
      autoSync = input.autoSync;
      await orca.storage.set(STORAGE_AUTO_SYNC, autoSync);
      notice = autoSync ? '已开启变更后自动同步到其他 Profile' : '已关闭自动同步，修改后需手动点击同步';
    }
    if (changedSource) return refresh();
    emit();
    return snapshot();
  }

  return {
    read,
    refresh,
    toggleModel,
    saveModel,
    removeModel,
    probeModel,
    setDefaultModel,
    updateQuickSettings,
    previewSync,
    syncAll,
    restoreSnapshot,
    setPreferences,
    dispose() {},
  };
}
