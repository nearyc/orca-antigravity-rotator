import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createWorker,
  executeDshSync,
  parseCordisPatchYaml,
  planDshSync,
  readDshProfileSnapshot,
  serializeCordisPatchYaml,
  setDshDefaultModel,
  toggleDshModel,
} from './src/worker.mjs';

function makeMockOrca() {
  const storage = new Map();
  const handlers = new Map();
  const emitted = [];
  return {
    storage: {
      async get(k) { return storage.get(k); },
      async set(k, v) { storage.set(k, v); },
    },
    panels: {
      handle(name, fn) { handlers.set(name, fn); return { dispose() { handlers.delete(name); } }; },
      post(event, data) { emitted.push({ event, data }); },
    },
    commands: { register() { return { dispose() {} }; } },
    events: { on() { return { dispose() {} }; } },
    statusBar: { set() {} },
    notifications: { show() {} },
    log() {},
    handlers,
    emitted,
  };
}

const SAMPLE_WEB_PATCH = `# Your patch layer for this dsh profile
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      q1:
        apiKeyEnv: ANTHROPIC_API_KEY
        api: openai-responses
        baseURL: https://chat-test.q1.com/v1
        models:
          - id: deepseek/deepseek-flash
            name: deepseek-v4-flash
            contextWindow: 1000000
            input:
              - text
              - image
          - id: gpt-6.3-astra
            name: gpt-6.3-astra
            contextWindow: 500000
      q1-3:
        apiKeyEnv: Q1_3_API_KEY
        api: google-generative-ai
        baseURL: https://chat-test.q1.com/v1beta
        models:
          - id: gemini-4-hydrogen
            name: gemini-4-hydrogen
            contextWindow: 500000
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: q1-3
    model: gemini-4-hydrogen
    reasoningEffort: low
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    models: []
`;

const SAMPLE_DESKTOP_PATCH = `# desktop patch
- id: permission
  name: "@deepseek-ai/dsh-permission-presets"
  config:
    defaultPreset: danger-full-access
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      q1:
        models:
          - id: old-model
            name: old-model
- id: locale
  name: "@deepseek-ai/dsh-client-locale"
  config:
    preference: zh
`;

const SAMPLE_ACP_PATCH = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers: {}
- id: acp
  name: "@deepseek-ai/dsh-acp"
  config:
    provider: q1
    model: old-model
`;

async function createTempProfiles() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-profiles-test-'));
  await fs.mkdir(path.join(root, 'web'), { recursive: true });
  await fs.mkdir(path.join(root, 'desktop'), { recursive: true });
  await fs.mkdir(path.join(root, 'acp'), { recursive: true });
  await fs.mkdir(path.join(root, 'dsh-tui'), { recursive: true });

  await fs.writeFile(path.join(root, 'web', 'cordis.patch.yml'), SAMPLE_WEB_PATCH, 'utf8');
  await fs.writeFile(path.join(root, 'web', 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { '@local/dsh-video': 'file:C:/NeePrograms/dsh-video/local-dsh-video-0.2.1.tgz' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@local/dsh-video'] } },
  }, null, 2));

  await fs.writeFile(path.join(root, 'desktop', 'cordis.patch.yml'), SAMPLE_DESKTOP_PATCH, 'utf8');
  await fs.writeFile(path.join(root, 'desktop', 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }, null, 2));

  await fs.writeFile(path.join(root, 'acp', 'cordis.patch.yml'), SAMPLE_ACP_PATCH, 'utf8');
  await fs.writeFile(path.join(root, 'acp', 'package.json'), JSON.stringify({
    name: 'dsh-profile-acp',
    private: true,
    dependencies: { '@deepseek-ai/dsh-hook-protocol': '0.2.2-rc.5' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
  }, null, 2));

  await fs.writeFile(path.join(root, 'dsh-tui', 'cordis.patch.yml'), SAMPLE_ACP_PATCH, 'utf8');
  await fs.writeFile(path.join(root, 'dsh-tui', 'package.json'), JSON.stringify({
    name: 'dsh-profile-dsh-tui',
    private: true,
    dependencies: { '@deepseek-harness-tui/dsh-tui': '0.20.2' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-harness-tui/dsh-tui'] } },
  }, null, 2));

  return root;
}

test('YAML parser round-trips cordis.patch.yml preserving comments and empty arrays', () => {
  const parsed = parseCordisPatchYaml(SAMPLE_WEB_PATCH);
  assert.equal(parsed.headerComments.length, 1);
  assert.equal(parsed.entries.length, 3);
  assert.equal(parsed.entries[0].config.providers.q1.models[0].id, 'deepseek/deepseek-flash');
  assert.deepEqual(parsed.entries[2].config.models, []);

  const reparsed = parseCordisPatchYaml(serializeCordisPatchYaml(parsed));
  assert.deepEqual(reparsed.entries, parsed.entries);
});

test('toggleDshModel disables non-default model and restores it at original position', async () => {
  const root = await createTempProfiles();
  try {
    await assert.rejects(
      () => toggleDshModel({ profilesDir: root, disabledModels: {}, providerId: 'q1-3', modelId: 'gemini-4-hydrogen', enabled: false }),
      /默认模型/,
    );

    const res1 = await toggleDshModel({
      profilesDir: root,
      disabledModels: {},
      providerId: 'q1',
      modelId: 'deepseek/deepseek-flash',
      enabled: false,
    });
    assert.ok(res1.disabledModels.q1['deepseek/deepseek-flash']);

    const snap1 = await readDshProfileSnapshot({ profilesDir: root, disabledModels: res1.disabledModels });
    assert.equal(snap1.enabledCount, 2);
    assert.equal(snap1.totalCount, 3);
    const q1 = snap1.providers.find((p) => p.id === 'q1');
    assert.equal(q1.models.find((m) => m.id === 'deepseek/deepseek-flash').enabled, false);

    const res2 = await toggleDshModel({
      profilesDir: root,
      disabledModels: res1.disabledModels,
      providerId: 'q1',
      modelId: 'deepseek/deepseek-flash',
      enabled: true,
    });
    assert.deepEqual(res2.disabledModels, {});

    const snap2 = await readDshProfileSnapshot({ profilesDir: root, disabledModels: res2.disabledModels });
    assert.equal(snap2.enabledCount, 3);
    assert.equal(snap2.providers.find((p) => p.id === 'q1').models[0].id, 'deepseek/deepseek-flash');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('executeDshSync mirrors web models and extensions while preserving target host entries', async () => {
  const root = await createTempProfiles();
  try {
    const planBefore = await planDshSync({ profilesDir: root });
    assert.equal(planBefore.targets.length, 3);
    assert.ok(planBefore.targets.every((t) => !t.inSync));

    const installCalls = [];
    const res = await executeDshSync({
      profilesDir: root,
      installDeps: true,
      runCmd: async (cmd, args, opts) => {
        installCalls.push({ cmd, args, cwd: opts.cwd });
      },
    });
    assert.equal(res.results.length, 3);
    assert.equal(installCalls.length, 3);

    const desktopPatch = parseCordisPatchYaml(await fs.readFile(path.join(root, 'desktop', 'cordis.patch.yml'), 'utf8'));
    assert.ok(desktopPatch.entries.some((e) => e.id === 'permission'));
    assert.ok(desktopPatch.entries.some((e) => e.id === 'locale'));
    const desktopPiAi = desktopPatch.entries.find((e) => e.id === 'llm-pi-ai');
    assert.equal(desktopPiAi.config.providers.q1.models[0].id, 'deepseek/deepseek-flash');

    const acpPatch = parseCordisPatchYaml(await fs.readFile(path.join(root, 'acp', 'cordis.patch.yml'), 'utf8'));
    const acpEntry = acpPatch.entries.find((e) => e.id === 'acp');
    assert.equal(acpEntry.config.provider, 'q1-3');
    assert.equal(acpEntry.config.model, 'gemini-4-hydrogen');

    const acpPkg = JSON.parse(await fs.readFile(path.join(root, 'acp', 'package.json'), 'utf8'));
    assert.equal(acpPkg.dependencies['@deepseek-ai/dsh-hook-protocol'], '0.2.2-rc.5');
    assert.equal(acpPkg.dependencies['@local/dsh-video'], 'file:C:/NeePrograms/dsh-video/local-dsh-video-0.2.1.tgz');
    assert.deepEqual(acpPkg.dsh.profile.bundles, [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-acp-app',
      '@local/dsh-video',
    ]);

    const planAfter = await planDshSync({ profilesDir: root });
    assert.ok(planAfter.targets.every((t) => t.inSync));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('worker deepseek handlers support toggleModel with autoSync and setDefaultModel', async () => {
  const root = await createTempProfiles();
  const orca = makeMockOrca();
  const worker = createWorker(orca, {
    run: async () => JSON.stringify({ accounts: [], activeAccount: null }),
    enableCodex: false,
    enableControlServer: false,
    dshProfilesDir: root,
  });
  try {
    const initial = await orca.handlers.get('deepseek.read')();
    assert.equal(initial.enabledCount, 3);
    assert.equal(initial.allInSync, false);

    await orca.handlers.get('deepseek.preferencesSet')({ autoSync: true });
    const afterToggle = await orca.handlers.get('deepseek.toggleModel')({
      providerId: 'q1',
      modelId: 'gpt-6.3-astra',
      enabled: false,
    });
    assert.equal(afterToggle.enabledCount, 2);
    assert.equal(afterToggle.allInSync, true);

    await setDshDefaultModel({ profilesDir: root, providerId: 'q1', modelId: 'deepseek/deepseek-flash' });
    const snap = await orca.handlers.get('deepseek.refresh')();
    assert.equal(snap.defaultModel.model, 'deepseek/deepseek-flash');
  } finally {
    worker.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('worker supports switching sourceProfile template (e.g. acp -> others) without leaking host-only entries', async () => {
  const root = await createTempProfiles();
  const orca = makeMockOrca();
  const acpExtraPatch = `${SAMPLE_ACP_PATCH}- id: agent-team
  name: "@deepseek-ai/dsh-agent-team"
  config:
    defaultEnabled: true
    maxTasks: 256
`;
  await fs.writeFile(path.join(root, 'acp', 'cordis.patch.yml'), acpExtraPatch, 'utf8');

  const worker = createWorker(orca, {
    run: async () => JSON.stringify({ accounts: [], activeAccount: null }),
    enableCodex: false,
    enableControlServer: false,
    dshProfilesDir: root,
  });
  try {
    const switched = await orca.handlers.get('deepseek.preferencesSet')({ sourceProfile: 'acp' });
    assert.equal(switched.sourceProfile, 'acp');
    assert.deepEqual(switched.profiles, ['web', 'acp', 'desktop', 'dsh-tui']);
    assert.equal(switched.allInSync, false);

    const synced = await orca.handlers.get('deepseek.syncAll')({ installDeps: false });
    assert.equal(synced.allInSync, true);

    const webPatch = parseCordisPatchYaml(await fs.readFile(path.join(root, 'web', 'cordis.patch.yml'), 'utf8'));
    assert.ok(webPatch.entries.some((e) => e.id === 'agent-team' && e.config?.defaultEnabled === true));
    assert.ok(!webPatch.entries.some((e) => e.id === 'acp'));
  } finally {
    worker.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('DeepSeek model CRUD, probe, scoped sync diff, quick settings, and snapshot rollback', async () => {
  const root = await createTempProfiles();
  const orca = makeMockOrca();
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    if (calls.length === 1) {
      return { ok: true, status: 200, async text() { return '{}'; } };
    }
    return { ok: false, status: 404, async text() { return JSON.stringify({ error: { message: 'model not found' } }); } };
  };

  const worker = createWorker(orca, {
    run: async () => JSON.stringify({ accounts: [], activeAccount: null }),
    enableCodex: false,
    enableControlServer: false,
    dshProfilesDir: root,
    env: { ANTHROPIC_API_KEY: 'test-key-redacted' },
    dshFetch: mockFetch,
  });

  try {
    await orca.handlers.get('deepseek.read')();

    // #1 Add & Edit model
    const afterAdd = await orca.handlers.get('deepseek.saveModel')({
      providerId: 'q1',
      model: { id: 'gpt-6.4-nova', name: 'GPT 6.4 Nova', contextWindow: 1000000, reasoningEfforts: 'low, high', input: ['text', 'image'] },
    });
    assert.equal(afterAdd.enabledCount, 4);
    assert.ok(afterAdd.snapshots.length >= 1);

    // #1 Probe model (200 OK & 404 fail)
    const probedOk = await orca.handlers.get('deepseek.probeModel')({ providerId: 'q1', modelId: 'gpt-6.4-nova' });
    assert.equal(probedOk.probeResults['q1/gpt-6.4-nova'].ok, true);
    assert.equal(calls[0].url, 'https://chat-test.q1.com/v1/responses');
    assert.equal(calls[0].body.model, 'gpt-6.4-nova');

    const probedFail = await orca.handlers.get('deepseek.probeModel')({ providerId: 'q1', modelId: 'gpt-6.4-nova' });
    assert.equal(probedFail.probeResults['q1/gpt-6.4-nova'].ok, false);
    assert.match(probedFail.probeResults['q1/gpt-6.4-nova'].detail, /model not found/);

    // #3 Quick settings
    const afterQuick = await orca.handlers.get('deepseek.updateQuickSettings')({
      agentTeamEnabled: true,
      agentTeamMaxTasks: 128,
      permissionPreset: 'workspace-write',
    });
    assert.equal(afterQuick.quickSettings.agentTeamEnabled, true);
    assert.equal(afterQuick.quickSettings.agentTeamMaxTasks, 128);
    assert.equal(afterQuick.quickSettings.permissionPreset, 'workspace-write');

    // #2 Scoped sync preview & execute (models only, skip plugins and otherPatches)
    const previewModelsOnly = await orca.handlers.get('deepseek.previewSync')({
      scopes: { models: true, defaultModel: false, otherPatches: false, plugins: false, extraFiles: false },
    });
    const desktopPreview = previewModelsOnly.targets.find((t) => t.name === 'desktop');
    assert.ok(desktopPreview.diff.addedModels.includes('q1/gpt-6.4-nova'));
    assert.equal(desktopPreview.pkgChanged, false);

    await orca.handlers.get('deepseek.syncAll')({
      installDeps: false,
      scopes: { models: true, defaultModel: false, otherPatches: false, plugins: false, extraFiles: false },
    });
    const desktopPatchAfter = parseCordisPatchYaml(await fs.readFile(path.join(root, 'desktop', 'cordis.patch.yml'), 'utf8'));
    assert.ok(!desktopPatchAfter.entries.some((e) => e.id === 'agent-team'));
    const desktopPkgAfter = JSON.parse(await fs.readFile(path.join(root, 'desktop', 'package.json'), 'utf8'));
    assert.deepEqual(desktopPkgAfter.dependencies, {});

    // #4 Snapshot rollback restores pre-add state
    const current = await orca.handlers.get('deepseek.read')();
    const earliestSnap = current.snapshots[current.snapshots.length - 1];
    const restored = await orca.handlers.get('deepseek.restoreSnapshot')({ snapshotId: earliestSnap.id });
    assert.equal(restored.enabledCount, 3);
    assert.equal(restored.quickSettings.agentTeamEnabled, false);
  } finally {
    worker.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('DeepSeek resolves API keys from ~/.dsh/.credentials.yaml refs', async () => {
  const outer = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cred-test-'));
  const profilesDir = path.join(outer, 'profiles');
  await fs.mkdir(path.join(profilesDir, 'web'), { recursive: true });
  await fs.writeFile(path.join(profilesDir, 'web', 'cordis.patch.yml'), SAMPLE_WEB_PATCH, 'utf8');
  await fs.writeFile(
    path.join(outer, '.credentials.yaml'),
    'version: 1\nrefs:\n  Q1_3_API_KEY: sk-dummy-from-creds\nrecords:\n  foo: bar\n',
    'utf8',
  );
  try {
    const snap = await readDshProfileSnapshot({ profilesDir, env: {} });
    const q13 = snap.providers.find((p) => p.id === 'q1-3');
    const q1 = snap.providers.find((p) => p.id === 'q1');
    assert.equal(q13.apiKeyPresent, true);
    assert.equal(q13.apiKeySource, 'credentials.yaml');
    assert.equal(q1.apiKeyPresent, false);
  } finally {
    await fs.rm(outer, { recursive: true, force: true });
  }
});

test('DeepSeek resolves flow-style refs in .credentials.yaml and ~/.dsh/.env', async () => {
  const outer = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cred-flow-test-'));
  const profilesDir = path.join(outer, 'profiles');
  await fs.mkdir(path.join(profilesDir, 'web'), { recursive: true });
  await fs.writeFile(path.join(profilesDir, 'web', 'cordis.patch.yml'), SAMPLE_WEB_PATCH, 'utf8');
  await fs.writeFile(
    path.join(outer, '.credentials.yaml'),
    'version: 1\nrefs: {Q1_3_API_KEY: sk-flow-creds, OTHER: foo}\nrecords:\n  foo: bar\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(outer, '.env'),
    'ANTHROPIC_API_KEY="sk-from-dotenv"\n',
    'utf8',
  );
  try {
    const snap = await readDshProfileSnapshot({ profilesDir, env: {} });
    const q13 = snap.providers.find((p) => p.id === 'q1-3');
    const q1 = snap.providers.find((p) => p.id === 'q1');
    assert.equal(q13.apiKeyPresent, true);
    assert.equal(q13.apiKeySource, 'credentials.yaml');
    assert.equal(q1.apiKeyPresent, true);
    assert.equal(q1.apiKeySource, 'dotenv');
  } finally {
    await fs.rm(outer, { recursive: true, force: true });
  }
});

test('executeDshSync syncs insert patch entries by id while preserving target-only inserts', async () => {
  const root = await createTempProfiles();
  try {
    const srcPatch = `${SAMPLE_WEB_PATCH}- insert:\n    - id: magpie-mcp-gemini-web\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: gemini-web\n        headers:\n          Authorization: Bearer secret-token\n        toolCallTimeoutMs: 180000\n`;
    const acpPatch = `${SAMPLE_ACP_PATCH}- insert:\n    - id: orca-dispatch-counts\n      name: counts.mjs\n- insert:\n    - id: magpie-mcp-gemini-web\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: gemini-web\n        headers:\n          Authorization: Bearer\n`;
    await fs.writeFile(path.join(root, 'web', 'cordis.patch.yml'), srcPatch, 'utf8');
    await fs.writeFile(path.join(root, 'acp', 'cordis.patch.yml'), acpPatch, 'utf8');

    const planBefore = await planDshSync({ profilesDir: root });
    const acpPlan = planBefore.targets.find((t) => t.name === 'acp');
    assert.equal(acpPlan.patchChanged, true);
    assert.ok(acpPlan.diff.changedPatchIds.includes('magpie-mcp-gemini-web'));

    await executeDshSync({ profilesDir: root, installDeps: false });

    const acpAfter = parseCordisPatchYaml(await fs.readFile(path.join(root, 'acp', 'cordis.patch.yml'), 'utf8'));
    const inserts = acpAfter.entries.flatMap((e) => (Array.isArray(e?.insert) ? e.insert : []));
    assert.ok(inserts.some((item) => item.id === 'orca-dispatch-counts'));
    const mcp = inserts.find((item) => item.id === 'magpie-mcp-gemini-web');
    assert.equal(mcp?.config?.headers?.Authorization, 'Bearer secret-token');
    assert.equal(mcp?.config?.toolCallTimeoutMs, 180000);

    const desktopAfter = parseCordisPatchYaml(await fs.readFile(path.join(root, 'desktop', 'cordis.patch.yml'), 'utf8'));
    const desktopInserts = desktopAfter.entries.flatMap((e) => (Array.isArray(e?.insert) ? e.insert : []));
    assert.equal(desktopInserts.find((item) => item.id === 'magpie-mcp-gemini-web')?.config?.toolCallTimeoutMs, 180000);

    const planAfter = await planDshSync({ profilesDir: root });
    assert.ok(planAfter.targets.every((t) => t.inSync));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
