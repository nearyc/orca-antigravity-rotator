import {
  DEFAULT_SOURCE_PROFILE,
  defaultDshProfilesDir,
  executeDshSync,
  planDshSync,
  readDshProfileSnapshot,
  setDshDefaultModel,
  toggleDshModel,
} from './profiles.mjs';

const STORAGE_DISABLED_MODELS = 'dsh.disabledModels';
const STORAGE_AUTO_SYNC = 'dsh.autoSyncProfiles';
const STORAGE_SOURCE_PROFILE = 'dsh.sourceProfile';

export function createDeepSeekController(orca, {
  profilesDir = undefined,
  env = process.env,
  now = Date.now,
} = {}) {
  const dir = profilesDir ?? defaultDshProfilesDir(env);
  let disabledModels = null;
  let autoSync = false;
  let sourceProfile = DEFAULT_SOURCE_PROFILE;
  let state = null;
  let notice = null;
  let lastError = null;
  let busy = false;

  async function ensurePrefsLoaded() {
    if (disabledModels !== null) return;
    const savedDisabled = await orca.storage.get(STORAGE_DISABLED_MODELS).catch(() => null);
    disabledModels = savedDisabled && typeof savedDisabled === 'object' ? savedDisabled : {};
    const savedAutoSync = await orca.storage.get(STORAGE_AUTO_SYNC).catch(() => null);
    autoSync = savedAutoSync === true;
    const savedSource = await orca.storage.get(STORAGE_SOURCE_PROFILE).catch(() => null);
    if (typeof savedSource === 'string' && savedSource.trim()) {
      sourceProfile = savedSource.trim();
    }
  }

  function snapshot() {
    return {
      ...(state ?? {
        profilesDir: dir,
        profiles: [],
        sourceProfile,
        defaultModel: null,
        providers: [],
        enabledCount: 0,
        totalCount: 0,
        extensions: [],
        targets: [],
        allInSync: true,
      }),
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
    try {
      state = await readDshProfileSnapshot({ profilesDir: dir, sourceProfile, disabledModels });
      sourceProfile = state.sourceProfile;
      lastError = null;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    emit();
    return snapshot();
  }

  async function read() {
    if (!state) return refresh();
    return snapshot();
  }

  async function toggleModel(providerId, modelId, enabled) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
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
      let syncMsg = '';
      if (autoSync) {
        const syncRes = await executeDshSync({ profilesDir: dir, sourceProfile, installDeps: false });
        const updated = syncRes.results.filter((r) => r.patchUpdated || r.pkgUpdated || r.extraUpdated > 0).length;
        syncMsg = updated > 0 ? `，并已自动同步至 ${updated} 个 Profile` : '';
      }
      notice = `已${enabled ? '启用' : '关闭'}模型 ${modelId}${syncMsg}`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function setDefaultModel(providerId, modelId, reasoningEffort) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      await setDshDefaultModel({ profilesDir: dir, sourceProfile, providerId, modelId, reasoningEffort });
      let syncMsg = '';
      if (autoSync) {
        const syncRes = await executeDshSync({ profilesDir: dir, sourceProfile, installDeps: false });
        const updated = syncRes.results.filter((r) => r.patchUpdated || r.pkgUpdated || r.extraUpdated > 0).length;
        syncMsg = updated > 0 ? `，并已自动同步至 ${updated} 个 Profile` : '';
      }
      notice = `已将默认模型设为 ${providerId}/${modelId}${syncMsg}`;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      busy = false;
    }
    return refresh();
  }

  async function previewSync() {
    await ensurePrefsLoaded();
    const plan = await planDshSync({ profilesDir: dir, sourceProfile });
    return {
      sourceProfile: plan.sourceProfile,
      targets: plan.targets.map((t) => ({
        name: t.name,
        inSync: t.inSync,
        patchChanged: t.patchChanged,
        pkgChanged: t.pkgChanged,
        extraChangedCount: t.extraChangedCount,
      })),
    };
  }

  async function syncAll({ installDeps = true } = {}) {
    await ensurePrefsLoaded();
    if (busy) return snapshot();
    busy = true;
    lastError = null;
    notice = null;
    emit();
    try {
      const res = await executeDshSync({ profilesDir: dir, sourceProfile, installDeps });
      const changed = res.results.filter((r) => r.patchUpdated || r.pkgUpdated || r.extraUpdated > 0);
      const failedInstalls = res.results.filter((r) => r.installStatus === 'failed');
      if (failedInstalls.length > 0) {
        notice = `已同步配置到 ${res.results.length} 个 Profile（${changed.length} 个有更新），但 ${failedInstalls.map((f) => f.name).join(', ')} 依赖安装失败：${failedInstalls[0].installError}`;
      } else if (changed.length === 0) {
        notice = `所有 ${res.results.length} 个 Profile 已与 ${res.sourceProfile} 保持一致。`;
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
      notice = autoSync ? '已开启模型变更后自动同步到其他 Profile' : '已关闭自动同步，修改后需手动点击同步';
    }
    if (changedSource) return refresh();
    emit();
    return snapshot();
  }

  return {
    read,
    refresh,
    toggleModel,
    setDefaultModel,
    previewSync,
    syncAll,
    setPreferences,
    dispose() {},
  };
}
