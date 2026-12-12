import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { OrcaFailure } from '../../clients/orca-cli.mjs';

export function defaultAgySettingsPath(home = homedir()) {
  return join(home, '.gemini', 'antigravity-cli', 'settings.json');
}

export function readProviderState(settingsPath = defaultAgySettingsPath()) {
  let rawText;
  try {
    rawText = readFileSync(settingsPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, provider: null, mode: 'account', data: {}, error: null };
    return { exists: false, provider: null, mode: 'unknown', data: null, error: '无法读取 Antigravity CLI settings.json。' };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { exists: true, provider: null, mode: 'unknown', data: null, error: 'Antigravity CLI settings.json 格式无效。' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, provider: null, mode: 'unknown', data: null, error: 'Antigravity CLI settings.json 根节点必须为对象。' };
  }
  const provider = typeof parsed.modelProvider === 'string' && parsed.modelProvider.trim()
    ? parsed.modelProvider.trim() : null;
  return {
    exists: true,
    provider,
    mode: provider === 'gemini' ? 'api' : 'account',
    data: parsed,
    error: null,
  };
}

export function writeProviderMode(settingsPath = defaultAgySettingsPath(), targetMode) {
  if (targetMode !== 'api' && targetMode !== 'account') {
    throw new OrcaFailure('不支持的计费模式。');
  }
  const state = readProviderState(settingsPath);
  if (state.error) throw new OrcaFailure(state.error);
  const next = { ...state.data };
  if (targetMode === 'api') next.modelProvider = 'gemini';
  else delete next.modelProvider;
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch {
    throw new OrcaFailure('无法写入 Antigravity CLI settings.json。');
  }
  return readProviderState(settingsPath);
}
