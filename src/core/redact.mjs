const CTRL_MULTILINE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001f\u007f]/g;

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>\]}））；，。]+/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SK_TOKEN_RE = /\bsk-(?:proj-)?[A-Za-z0-9._-]{8,}/g;
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,})/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{8,}/g;
const KV_SECRET_RE = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|password|passwd|authorization)\b(\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s,;'"<>\]})]+)/gi;

export function sanitizeSafeUrl(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(CTRL_SINGLE_RE, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function redactSensitiveText(value) {
  if (value === null || value === undefined) return '';
  let text = String(value).replace(CTRL_MULTILINE_RE, '');
  if (!text) return '';

  // Strip query strings and fragments (and embedded credentials) from inline URLs.
  text = text.replace(URL_IN_TEXT_RE, (rawUrl) => {
    const stripped = rawUrl.replace(/[.,;:!?)]+$/, '');
    const suffix = rawUrl.slice(stripped.length);
    const safe = sanitizeSafeUrl(stripped);
    return safe ? `${safe}${suffix}` : '[URL_REMOVED]';
  });

  text = text
    .replace(SK_TOKEN_RE, '[REDACTED]')
    .replace(GOOGLE_KEY_RE, '[REDACTED]')
    .replace(GITHUB_TOKEN_RE, '[REDACTED]')
    .replace(SLACK_TOKEN_RE, '[REDACTED]')
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(KV_SECRET_RE, '$1$2[REDACTED]');

  return text;
}

export function cleanRedactedText(value, maxLen = null) {
  const cleaned = redactSensitiveText(value).replace(CTRL_SINGLE_RE, ' ').replace(/\s+/g, ' ').trim();
  if (Number.isInteger(maxLen) && maxLen > 0 && cleaned.length > maxLen) {
    return `${cleaned.slice(0, maxLen - 1)}…`;
  }
  return cleaned;
}

function extractRawErrorMessage(errObj) {
  if (!errObj) return '';
  if (typeof errObj === 'string') return errObj;
  if (typeof errObj === 'object') {
    if (typeof errObj.error?.message === 'string') return errObj.error.message;
    if (typeof errObj.error === 'string') return errObj.error;
    if (typeof errObj.message === 'string') return errObj.message;
    if (typeof errObj.stderr === 'string' && errObj.stderr.trim()) return errObj.stderr;
    if (typeof errObj.stdout === 'string' && errObj.stdout.trim()) return errObj.stdout;
    if (typeof errObj.code === 'string') return errObj.code;
  }
  return '';
}

export function mapOrcaCliError(errObj, fallback = 'Orca 命令执行失败') {
  const code = typeof errObj === 'object' && errObj ? String(errObj.code ?? errObj.error?.code ?? '') : '';
  const raw = extractRawErrorMessage(errObj);
  const redacted = cleanRedactedText(raw, 160);
  const lower = `${code} ${redacted}`.toLowerCase();

  if (errObj?.killed || code === 'ETIMEDOUT' || lower.includes('timed out') || lower.includes('timeout')) {
    return 'Orca 命令超时';
  }
  if (code === 'ENOENT' || lower.includes('not found') && lower.includes('orca')) {
    return '找不到 Orca 命令行程序';
  }
  if (code === 'EACCES' || code === 'EPERM' || lower.includes('access denied') || lower.includes('permission denied')) {
    return 'Orca 访问权限不足';
  }
  if (lower.includes('bot not found') || lower.includes('unknown bot')) {
    return '未找到目标 Bot 会话';
  }
  if (lower.includes('chat not found') || lower.includes('session not found')) {
    return '未找到目标会话';
  }
  if (lower.includes('unexpected token') || lower.includes('invalid json')) {
    return '无法解析 Orca 的返回结果';
  }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || lower.includes('maxbuffer')) {
    return 'Orca 返回数据过大';
  }
  if (!redacted) return fallback;
  const firstLine = redacted.replace(/^error:\s*/i, '').trim();
  return firstLine || fallback;
}
