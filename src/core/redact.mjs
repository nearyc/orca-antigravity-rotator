import { createHash } from 'node:crypto';

const CTRL_MULTILINE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001f\u007f]/g;

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>\]}））；，。]+/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SK_TOKEN_RE = /\bsk-(?:proj-)?[A-Za-z0-9._-]{8,}/g;
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,})/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{8,}/g;
const SENSITIVE_KEYS_GROUP = '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|session[_-]?token|auth[_-]?token|cookie|token|secret|password|passwd|authorization)';
const SENSITIVE_KEY_NAME_RE = new RegExp(`^${SENSITIVE_KEYS_GROUP}$`, 'i');
const KV_PREFIX_RE = new RegExp(`(?<![A-Za-z0-9_])(["']?${SENSITIVE_KEYS_GROUP}["']?[ \\t]*[:=][ \\t]*)`, 'gi');
const SENSITIVE_ASSIGN_START_RE = new RegExp(`^["']?${SENSITIVE_KEYS_GROUP}["']?[ \\t]*[:=]`, 'i');
const COOKIE_KEY_PREFIX_RE = /\bcookie\b/i;
const REDACTED_MARKER_RE = /^(?:"\[REDACTED\]"|'\[REDACTED\]'|\[REDACTED\](?=$|[\s,;<>\]})"']))/;
const KV_DELIM_SET = new Set([',', ';', '}', ']', ')', '>', '<']);
const UNQUOTED_STOP_RE = /[\s,;<>\]})"']/;
const SENSITIVE_PATH_RE = /\/(?:token|tokens|secret|secrets|apikey|api[_-]?key|auth|oauth|credentials?|password|passwd|session|cookie)(?:\/|$)/i;
const LONG_TOKEN_SEG_RE = /(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9._~-]{24,}/;
const SAFE_EXTERNAL_ID_RE = /^[A-Za-z0-9:._-]{1,64}$/;
const SAFE_ID_PREFIX_RE = /^[A-Za-z0-9_-]{1,16}$/;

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
    const pathname = parsed.pathname || '/';
    if (SENSITIVE_PATH_RE.test(pathname)) return null;
    const segments = pathname.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (SK_TOKEN_RE.test(seg) || GOOGLE_KEY_RE.test(seg) || GITHUB_TOKEN_RE.test(seg) || SLACK_TOKEN_RE.test(seg)) {
        SK_TOKEN_RE.lastIndex = 0;
        GOOGLE_KEY_RE.lastIndex = 0;
        GITHUB_TOKEN_RE.lastIndex = 0;
        SLACK_TOKEN_RE.lastIndex = 0;
        return null;
      }
      SK_TOKEN_RE.lastIndex = 0;
      GOOGLE_KEY_RE.lastIndex = 0;
      GITHUB_TOKEN_RE.lastIndex = 0;
      SLACK_TOKEN_RE.lastIndex = 0;
      if (LONG_TOKEN_SEG_RE.test(seg)) return null;
    }
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

export function sanitizeSafeExternalId(rawId, prefix = 'ext') {
  if (rawId === null || rawId === undefined) return '';
  const text = String(rawId).replace(CTRL_SINGLE_RE, '').trim();
  if (!text) return '';
  if (
    SAFE_EXTERNAL_ID_RE.test(text) &&
    !LONG_TOKEN_SEG_RE.test(text) &&
    redactSensitiveText(text) === text
  ) {
    return text;
  }
  const safePrefix = SAFE_ID_PREFIX_RE.test(String(prefix)) ? String(prefix) : 'ext';
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
  return `${safePrefix}_${hash}`;
}

function findUnescapedQuote(str, quoteChar, startIdx = 1) {
  for (let i = startIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === quoteChar) return i;
  }
  return -1;
}

function advanceQuoteState(line, from, to, state) {
  for (let i = from; i < to; i += 1) {
    const ch = line[i];
    if (ch === '\\') {
      if (i + 1 < to) i += 1;
      continue;
    }
    if (ch === '"') {
      if (!state.inSingle) state.inDouble = !state.inDouble;
    } else if (ch === "'") {
      if (state.inDouble) continue;
      const isWordApostrophe = i > 0
        && i + 1 < line.length
        && /[A-Za-z]/.test(line[i - 1])
        && /[A-Za-z]/.test(line[i + 1]);
      if (!isWordApostrophe) state.inSingle = !state.inSingle;
    }
  }
}

function isCookieTerminator(ch, quoteState) {
  if (ch === '}' || ch === ']' || ch === ')') return true;
  if (quoteState.inDouble && ch === '"') return true;
  if (quoteState.inSingle && ch === "'") return true;
  return false;
}

function redactKvLine(line) {
  if (!line) return line;
  let out = '';
  let cursor = 0;
  const quoteState = { inDouble: false, inSingle: false };
  KV_PREFIX_RE.lastIndex = 0;
  while (cursor < line.length) {
    KV_PREFIX_RE.lastIndex = cursor;
    const match = KV_PREFIX_RE.exec(line);
    if (!match) {
      out += line.slice(cursor);
      break;
    }
    const prefix = match[1];
    const start = match.index;
    const keyEnd = start + prefix.length;
    advanceQuoteState(line, cursor, keyEnd, quoteState);
    out += line.slice(cursor, keyEnd);

    const rest = line.slice(keyEnd);
    const isCookie = COOKIE_KEY_PREFIX_RE.test(prefix);
    const markerMatch = REDACTED_MARKER_RE.exec(rest);
    if (markerMatch) {
      const afterMarker = rest[markerMatch[0].length] ?? '';
      const safeCookieEnd = !isCookie
        || !markerMatch[0].startsWith('[REDACTED]')
        || afterMarker === ''
        || isCookieTerminator(afterMarker, quoteState);
      if (safeCookieEnd) {
        out += markerMatch[0];
        cursor = keyEnd + markerMatch[0].length;
        continue;
      }
    }
    if (rest === '' || KV_DELIM_SET.has(rest[0])) {
      cursor = keyEnd;
      continue;
    }
    if (SENSITIVE_ASSIGN_START_RE.test(rest)) {
      cursor = keyEnd;
      continue;
    }

    const first = rest[0];
    if (first === '"' || first === "'") {
      const nextCh = rest[1] ?? '';
      const inOuterQuote = first === '"' ? quoteState.inDouble : quoteState.inSingle;
      const isClosingOuterQuote =
        rest.length === 1 ||
        (inOuterQuote && (nextCh === '' || /[\s,;<>\]})]/.test(nextCh)));
      if (isClosingOuterQuote) {
        out += first;
        if (first === '"') quoteState.inDouble = !quoteState.inDouble;
        else quoteState.inSingle = !quoteState.inSingle;
        cursor = keyEnd + 1;
        continue;
      }
      const closeIdx = findUnescapedQuote(rest, first, 1);
      if (closeIdx > 0) {
        out += `${first}[REDACTED]${first}`;
        cursor = keyEnd + closeIdx + 1;
      } else {
        out += `${first}[REDACTED]${first}`;
        cursor = line.length;
      }
      continue;
    }

    if (isCookie) {
      let endRel = rest.length;
      const scanStart = rest.startsWith('[REDACTED]') ? 10 : 0;
      for (let i = scanStart; i < rest.length; i += 1) {
        const ch = rest[i];
        if (ch === '\\') {
          if (i + 1 < rest.length) i += 1;
          continue;
        }
        if (isCookieTerminator(ch, quoteState)) {
          endRel = i;
          break;
        }
      }
      out += '[REDACTED]';
      cursor = keyEnd + endRel;
      continue;
    }

    const scanOffset = rest.startsWith('[REDACTED]') ? 10 : 0;
    const stopIdx = rest.slice(scanOffset).search(UNQUOTED_STOP_RE);
    const endRel = stopIdx === -1 ? rest.length : scanOffset + stopIdx;
    out += '[REDACTED]';
    cursor = keyEnd + endRel;
  }
  return out;
}

function redactKvSecrets(text) {
  const parts = text.split(/(\r\n|\n|\r)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = redactKvLine(parts[i]);
  }
  return parts.join('');
}

export function redactSensitiveText(value) {
  if (value === null || value === undefined) return '';
  let text = String(value).replace(CTRL_MULTILINE_RE, '');
  if (!text) return '';

  // Strip query strings, fragments, credentials, and reject sensitive paths in inline URLs.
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
    .replace(BEARER_RE, '$1 [REDACTED]');

  return redactKvSecrets(text);
}

export function redactValue(value, depth = 0, maxDepth = 24) {
  if (depth > maxDepth) return '[TRUNCATED]';
  if (typeof value === 'string') return redactSensitiveText(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, maxDepth));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY_NAME_RE.test(key) ? '[REDACTED]' : redactValue(val, depth + 1, maxDepth);
  }
  return out;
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

export function mapOrcaCliError(errObj, fallback = 'ORCA_CLI_ERROR') {
  const rawCode = typeof errObj === 'object' && errObj ? (errObj.code ?? errObj.error?.code) : undefined;
  const code = rawCode !== undefined ? String(rawCode) : '';
  const raw = extractRawErrorMessage(errObj);
  const lower = `${code} ${raw}`.toLowerCase();

  if (errObj?.killed || code === 'ETIMEDOUT' || lower.includes('timed out') || lower.includes('timeout')) {
    return 'Orca 命令超时';
  }
  if (code === 'ENOENT' || (lower.includes('not found') && lower.includes('orca'))) {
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
  // Never echo arbitrary raw unknown CLI stderr/stdout/messages.
  if (typeof rawCode === 'number' && Number.isInteger(rawCode)) {
    return `ORCA_CLI_ERROR (exit ${rawCode})`;
  }
  return fallback && /^ORCA_/.test(fallback) ? fallback : 'ORCA_CLI_ERROR';
}
