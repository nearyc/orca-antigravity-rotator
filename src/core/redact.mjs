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

function advanceScanState(line, from, to, state) {
  for (let i = from; i < to; i += 1) {
    const ch = line[i];
    if (ch === '\\') {
      if (i + 1 < to) i += 1;
      continue;
    }
    if (ch === '"') {
      if (!state.inSingle) state.inDouble = !state.inDouble;
      continue;
    }
    if (ch === "'") {
      if (state.inDouble) continue;
      const isWordApostrophe = i > 0
        && i + 1 < line.length
        && /[A-Za-z]/.test(line[i - 1])
        && /[A-Za-z]/.test(line[i + 1]);
      if (!isWordApostrophe) state.inSingle = !state.inSingle;
      continue;
    }
    if (state.inDouble || state.inSingle) continue;
    if (ch === '{') state.outerBraces += 1;
    else if (ch === '}') { if (state.outerBraces > 0) state.outerBraces -= 1; }
    else if (ch === '[') state.outerBrackets += 1;
    else if (ch === ']') { if (state.outerBrackets > 0) state.outerBrackets -= 1; }
    else if (ch === '(') state.outerParens += 1;
    else if (ch === ')') { if (state.outerParens > 0) state.outerParens -= 1; }
  }
}

function isPairedOuterCookieTerminator(ch, state) {
  if (state.inDouble) return ch === '"';
  if (state.inSingle) return ch === "'";
  if (ch === '}') return state.outerBraces > 0;
  if (ch === ']') return state.outerBrackets > 0;
  if (ch === ')') return state.outerParens > 0;
  return false;
}

const COOKIE_QUOTED_MARKER_RE = /^(?:"\[REDACTED\]"|'\[REDACTED\]')/;
const TRAILING_EMPTY_SENSITIVE_KV_RE = new RegExp(`(?<![A-Za-z0-9_])(["']?${SENSITIVE_KEYS_GROUP}["']?[ \\t]*[:=])$`, 'i');

function isCookieStandaloneEnd(rest, endIdx, scanState) {
  const immediate = rest[endIdx] ?? '';
  if (immediate === '') return true;
  if (immediate === ',' || isPairedOuterCookieTerminator(immediate, scanState)) return true;
  if (immediate !== ' ' && immediate !== '\t') return false;
  let i = endIdx;
  while (i < rest.length && (rest[i] === ' ' || rest[i] === '\t')) i += 1;
  if (i >= rest.length) return true;
  if (rest[i] === ';') return false;
  return true;
}

function consumeCookieValue(rest, scanState) {
  const inQuote = scanState.inDouble || scanState.inSingle;
  let endRel = rest.length;
  let foundOuterClose = false;
  let localDouble = false;
  let localSingle = false;
  let localBraces = 0;
  let localBrackets = 0;
  let localParens = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '\\') {
      if (i + 1 < rest.length) i += 1;
      continue;
    }
    if (inQuote) {
      if ((scanState.inDouble && ch === '"') || (scanState.inSingle && ch === "'")) {
        endRel = i;
        foundOuterClose = true;
        break;
      }
      continue;
    }
    if (localDouble) {
      if (ch === '"') localDouble = false;
      continue;
    }
    if (localSingle) {
      if (ch === "'") localSingle = false;
      continue;
    }
    if (ch === '"') { localDouble = true; continue; }
    if (ch === "'") { localSingle = true; continue; }
    if (ch === '{') { localBraces += 1; continue; }
    if (ch === '[') { localBrackets += 1; continue; }
    if (ch === '(') { localParens += 1; continue; }
    if (ch === '}') {
      if (localBraces > 0) localBraces -= 1;
      else if (scanState.outerBraces > 0) { endRel = i; break; }
      continue;
    }
    if (ch === ']') {
      if (localBrackets > 0) localBrackets -= 1;
      else if (scanState.outerBrackets > 0) { endRel = i; break; }
      continue;
    }
    if (ch === ')') {
      if (localParens > 0) localParens -= 1;
      else if (scanState.outerParens > 0) { endRel = i; break; }
      continue;
    }
  }
  return { endRel, foundOuterClose };
}

function redactKvLine(line) {
  if (!line) return line;
  let out = '';
  let cursor = 0;
  const scanState = { inDouble: false, inSingle: false, outerBraces: 0, outerBrackets: 0, outerParens: 0 };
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
    advanceScanState(line, cursor, keyEnd, scanState);
    out += line.slice(cursor, keyEnd);

    const rest = line.slice(keyEnd);
    const isCookie = COOKIE_KEY_PREFIX_RE.test(prefix);

    if (isCookie) {
      const inQuote = scanState.inDouble || scanState.inSingle;
      // (a) Empty value or paired outer boundary
      if (rest === '' || isPairedOuterCookieTerminator(rest[0], scanState)) {
        cursor = keyEnd;
        continue;
      }
      // (b) Idempotent already-redacted Cookie marker (';' after optional hws is NOT a safe terminator)
      if (!inQuote) {
        const quotedMarker = COOKIE_QUOTED_MARKER_RE.exec(rest);
        if (quotedMarker && isCookieStandaloneEnd(rest, quotedMarker[0].length, scanState)) {
          out += quotedMarker[0];
          cursor = keyEnd + quotedMarker[0].length;
          continue;
        }
      } else if (rest.startsWith('[REDACTED]')) {
        const outerQuote = scanState.inDouble ? '"' : "'";
        if ((rest[10] ?? '') === outerQuote) {
          out += '[REDACTED]';
          cursor = keyEnd + 10;
          continue;
        }
      }
      // (c) Valid standalone quoted Cookie (e.g. JSON {"cookie": "a=1; b=2", "ok": true}); ';' after optional hws continues to (d)
      if (!inQuote && (rest[0] === '"' || rest[0] === "'")) {
        const closeIdx = findUnescapedQuote(rest, rest[0], 1);
        if (closeIdx > 0 && isCookieStandaloneEnd(rest, closeIdx + 1, scanState)) {
          out += `${rest[0]}[REDACTED]${rest[0]}`;
          cursor = keyEnd + closeIdx + 1;
          continue;
        }
      }
      // (d) Full Cookie consumption tracking local quotes & nested brackets until paired outer boundary or EOL
      const { endRel, foundOuterClose } = consumeCookieValue(rest, scanState);
      if (inQuote) {
        const outerQuote = scanState.inDouble ? '"' : "'";
        out += foundOuterClose ? '[REDACTED]' : `[REDACTED]${outerQuote}`;
      } else {
        out += '"[REDACTED]"';
      }
      cursor = keyEnd + endRel;
      continue;
    }

    const markerMatch = REDACTED_MARKER_RE.exec(rest);
    if (markerMatch) {
      out += markerMatch[0];
      cursor = keyEnd + markerMatch[0].length;
      continue;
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
      const inOuterQuote = first === '"' ? scanState.inDouble : scanState.inSingle;
      const isClosingOuterQuote =
        rest.length === 1 ||
        (inOuterQuote && (nextCh === '' || /[\s,;<>\]})]/.test(nextCh)));
      if (isClosingOuterQuote) {
        out += first;
        if (first === '"') scanState.inDouble = !scanState.inDouble;
        else scanState.inSingle = !scanState.inSingle;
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

    const scanOffset = rest.startsWith('[REDACTED]') ? 10 : 0;
    const stopIdx = rest.slice(scanOffset).search(UNQUOTED_STOP_RE);
    const endRel = stopIdx === -1 ? rest.length : scanOffset + stopIdx;
    out += '[REDACTED]';
    cursor = keyEnd + endRel;
  }
  return out;
}

function redactCrossLineValue(nextLine, { isCookie, keyIndent, keyLineState, isJsonColonKey = false }) {
  const indentLen = nextLine.match(/^[ \t]*/)[0].length;
  const indent = nextLine.slice(0, indentLen);
  const trimmedNext = nextLine.slice(indentLen);
  if (!trimmedNext) return null;

  const first = trimmedNext[0];
  // Case A: cross-line quoted value (embedded / truncated JSON; does not require deeper indent)
  if (first === '"' || first === "'") {
    const closeIdx = findUnescapedQuote(trimmedNext, first, 1);
    if (closeIdx > 0 && /^[ \t]*:/.test(trimmedNext.slice(closeIdx + 1))) {
      return null; // Next JSON property key, not a value for the preceding key
    }
    if (isCookie && closeIdx > 0 && !isCookieStandaloneEnd(trimmedNext, closeIdx + 1, keyLineState)) {
      const { endRel } = consumeCookieValue(trimmedNext, keyLineState);
      return `${indent}"[REDACTED]"${trimmedNext.slice(endRel)}`;
    }
    if (closeIdx > 0) {
      return `${indent}${first}[REDACTED]${first}${trimmedNext.slice(closeIdx + 1)}`;
    }
    return `${indent}${first}[REDACTED]${first}`;
  }

  // Case B: strictly deeper indented unquoted continuation value (e.g. YAML / folded Cookie header),
  // plus equal-indent embedded JSON primitives (e.g. "password":\n  123456,)
  const isEqualIndentJsonPrimitive = isJsonColonKey
    && indentLen >= keyIndent
    && /^[A-Za-z0-9._+/=-]+(?=$|[ \t]*[,}\]])/.test(trimmedNext)
    && !REDACTED_MARKER_RE.test(trimmedNext);
  if (indentLen <= keyIndent && !isEqualIndentJsonPrimitive) return null;
  if (first === '}' || first === ']' || first === ')') return null;
  if (!isCookie) {
    if (SENSITIVE_ASSIGN_START_RE.test(trimmedNext)) return null;
    if (REDACTED_MARKER_RE.test(trimmedNext)) return null;
  } else {
    const qm = COOKIE_QUOTED_MARKER_RE.exec(trimmedNext);
    if (qm && isCookieStandaloneEnd(trimmedNext, qm[0].length, keyLineState)) return null;
  }

  if (isCookie && !isEqualIndentJsonPrimitive) {
    const { endRel } = consumeCookieValue(trimmedNext, keyLineState);
    return `${indent}"[REDACTED]"${trimmedNext.slice(endRel)}`;
  }
  const stopIdx = trimmedNext.search(UNQUOTED_STOP_RE);
  const endRel = stopIdx === -1 ? trimmedNext.length : stopIdx;
  return `${indent}${isCookie ? '"[REDACTED]"' : '[REDACTED]'}${trimmedNext.slice(endRel)}`;
}

const COOKIE_UNFOLD_LINE_RE = /(?<![A-Za-z0-9_"'])cookie[ \t]*[:=]/i;
const CONTAINER_CLOSE_LINE_RE = /^[ \t]*[}\])]/;
const JSON_PROP_KEY_LINE_RE = /^[ \t]*["'][^"'\r\n]+["'][ \t]*:/;

function unfoldCookieContinuations(text) {
  const parts = text.split(/(\r\n|\n|\r)/);
  const out = [];
  let i = 0;
  while (i < parts.length) {
    const line = parts[i];
    if (!COOKIE_UNFOLD_LINE_RE.test(line)) {
      out.push(line);
      if (i + 1 < parts.length) out.push(parts[i + 1]);
      i += 2;
      continue;
    }
    const keyIndent = line.match(/^[ \t]*/)[0].length;
    let merged = line;
    let nextIdx = i + 2;
    while (nextIdx < parts.length) {
      const nextLine = parts[nextIdx];
      if (!nextLine.trim()) break;
      const nextIndent = nextLine.match(/^[ \t]*/)[0].length;
      if (nextIndent <= keyIndent) break;
      if (CONTAINER_CLOSE_LINE_RE.test(nextLine)) break;
      if (JSON_PROP_KEY_LINE_RE.test(nextLine)) break;
      merged = `${merged} ${nextLine.trim()}`;
      nextIdx += 2;
    }
    out.push(merged);
    if (nextIdx - 1 < parts.length && nextIdx - 1 > i) {
      out.push(parts[nextIdx - 1]);
    }
    i = nextIdx;
  }
  return out.join('');
}

function getLineIndentAt(text, idx) {
  let lineStart = idx;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') lineStart -= 1;
  let p = lineStart;
  while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1;
  return p - lineStart;
}

function isStructuredContainerStart(text, idx) {
  const pair = text.slice(idx, idx + 2);
  if (/^(?:\{["'\r\n]|\["|\['|\[\{|\[\[|\[\r|\[\n|\{\{)/.test(pair)) return true;
  if (text[idx] === '{' && pair[1] === ' ') {
    return /[:'"]/.test(text.slice(idx, idx + 40));
  }
  return false;
}

function consumeBalancedContainer(text, startIdx) {
  const stack = [];
  let inString = false;
  let quoteChar = '';
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        if (i + 1 < text.length) i += 1;
        continue;
      }
      if (ch === quoteChar) {
        inString = false;
        quoteChar = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
      continue;
    }
    if (ch === '{') {
      stack.push('}');
      continue;
    }
    if (ch === '[') {
      stack.push(']');
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (stack.length > 0 && ch === stack[stack.length - 1]) {
        stack.pop();
        if (stack.length === 0) return { endIdx: i + 1, closed: true };
      }
    }
  }
  return { endIdx: text.length, closed: false };
}

function redactContainerKvValues(text) {
  if (!text || (!text.includes('{') && !text.includes('['))) return text;
  let out = '';
  let cursor = 0;
  KV_PREFIX_RE.lastIndex = 0;
  while (cursor < text.length) {
    KV_PREFIX_RE.lastIndex = cursor;
    const match = KV_PREFIX_RE.exec(text);
    if (!match) {
      out += text.slice(cursor);
      break;
    }
    const prefix = match[1];
    const start = match.index;
    const keyEnd = start + prefix.length;
    let valStart = keyEnd;
    let crossedNewline = false;
    while (valStart < text.length) {
      const ch = text[valStart];
      if (ch === ' ' || ch === '\t') { valStart += 1; continue; }
      if (ch === '\r' || ch === '\n') { crossedNewline = true; valStart += 1; continue; }
      break;
    }
    const first = text[valStart];
    if (first !== '{' && first !== '[') {
      out += text.slice(cursor, keyEnd);
      cursor = keyEnd;
      continue;
    }
    if (text.startsWith('[REDACTED]', valStart)) {
      out += text.slice(cursor, keyEnd);
      cursor = keyEnd;
      continue;
    }
    if (crossedNewline) {
      const isJsonQuotedKey = /^["']/.test(prefix);
      const keyIndent = getLineIndentAt(text, start);
      const valLineIndent = getLineIndentAt(text, valStart);
      if (!isJsonQuotedKey && valLineIndent <= keyIndent && !isStructuredContainerStart(text, valStart)) {
        out += text.slice(cursor, keyEnd);
        cursor = keyEnd;
        continue;
      }
    }
    const { endIdx } = consumeBalancedContainer(text, valStart);
    out += text.slice(cursor, valStart);
    out += '"[REDACTED]"';
    cursor = endIdx;
  }
  return out;
}

function redactKvSecrets(text) {
  const parts = text.split(/(\r\n|\n|\r)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = redactKvLine(parts[i]);
    const trimmedEnd = parts[i].trimEnd();
    const trailingMatch = TRAILING_EMPTY_SENSITIVE_KV_RE.exec(trimmedEnd);
    if (!trailingMatch) continue;

    let nextIdx = i + 2;
    while (nextIdx < parts.length && !parts[nextIdx].trim()) nextIdx += 2;
    if (nextIdx >= parts.length) continue;

    const isCookie = COOKIE_KEY_PREFIX_RE.test(trailingMatch[1]);
    const isJsonColonKey = /^["']/.test(trailingMatch[1]) && trimmedEnd.endsWith(':');
    const keyIndent = parts[i].match(/^[ \t]*/)[0].length;
    const keyLineState = { inDouble: false, inSingle: false, outerBraces: 0, outerBrackets: 0, outerParens: 0 };
    advanceScanState(parts[i], 0, parts[i].length, keyLineState);

    const updatedNext = redactCrossLineValue(parts[nextIdx], { isCookie, keyIndent, keyLineState, isJsonColonKey });
    if (updatedNext !== null) parts[nextIdx] = updatedNext;
  }
  return parts.join('');
}

function hasSensitiveContainerValue(value, depth = 0) {
  if (depth > 24 || value === null || typeof value !== 'object') return false;
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_NAME_RE.test(k) && v !== null && typeof v === 'object') return true;
    if (hasSensitiveContainerValue(v, depth + 1)) return true;
  }
  return false;
}

function redactValueInternal(value, depth = 0, maxDepth = 24, jsonDepth = 0) {
  if (depth > maxDepth) return '[TRUNCATED]';
  if (typeof value === 'string') return redactSensitiveText(value, { jsonDepth });
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redactValueInternal(item, depth + 1, maxDepth, jsonDepth));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY_NAME_RE.test(key) ? '[REDACTED]' : redactValueInternal(val, depth + 1, maxDepth, jsonDepth);
  }
  return out;
}

export function redactSensitiveText(value, { jsonDepth = 0 } = {}) {
  if (value === null || value === undefined) return '';
  let text = String(value).replace(CTRL_MULTILINE_RE, '');
  if (!text) return '';

  // Layer 1: Valid whole JSON containers (multiline, nested sensitive containers, or unicode-escaped keys)
  if (jsonDepth < 2) {
    const trimmed = text.trim();
    const isJsonContainer =
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'));
    if (isJsonContainer) {
      try {
        const parsed = JSON.parse(trimmed);
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          (/[\r\n]|\\u[0-9a-fA-F]{4}/.test(trimmed) || hasSensitiveContainerValue(parsed))
        ) {
          const origJson = JSON.stringify(parsed);
          const redactedObj = redactValueInternal(parsed, 0, 24, jsonDepth + 1);
          const redactedJson = JSON.stringify(redactedObj);
          if (redactedJson !== origJson) return redactedJson;
        }
      } catch {
        // Not valid JSON; fall through to inline/cross-line scanners.
      }
    }
  }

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

  // Stage 2: unfold contiguous deeper-indented non-JSON Cookie continuations
  text = unfoldCookieContinuations(text);
  // Stage 3: consume balanced/truncated embedded sensitive JSON containers (arrays/objects)
  text = redactContainerKvValues(text);
  // Stage 4: inline & cross-line scalar KV redaction
  return redactKvSecrets(text);
}

export function redactValue(value, depth = 0, maxDepth = 24) {
  return redactValueInternal(value, depth, maxDepth, 0);
}

export function cleanRedactedText(value, maxLen = null) {
  const redacted = redactSensitiveText(value);
  const lines = redacted
    .split(/\r\n|\n|\r/)
    .map((l) => l.replace(CTRL_SINGLE_RE, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  for (let i = 0; i < lines.length - 1; i += 1) {
    const m = TRAILING_EMPTY_SENSITIVE_KV_RE.exec(lines[i]);
    if (!m) continue;
    const isCookie = COOKIE_KEY_PREFIX_RE.test(m[1]);
    const lineState = { inDouble: false, inSingle: false, outerBraces: 0, outerBrackets: 0, outerParens: 0 };
    advanceScanState(lines[i], 0, lines[i].length, lineState);
    // Skip padding when Layer 2 already redacted the following cross-line value in place.
    if (!isCookie) {
      if (REDACTED_MARKER_RE.test(lines[i + 1])) continue;
      if (SENSITIVE_ASSIGN_START_RE.test(lines[i + 1])) continue;
    } else if (lineState.inDouble || lineState.inSingle) {
      const outerQuote = lineState.inDouble ? '"' : "'";
      if (lines[i + 1].startsWith('[REDACTED]') && (lines[i + 1][10] ?? '') === outerQuote) continue;
    } else {
      const qm = COOKIE_QUOTED_MARKER_RE.exec(lines[i + 1]);
      if (qm && isCookieStandaloneEnd(lines[i + 1], qm[0].length, lineState)) continue;
    }
    const sep = lines[i].endsWith(':') ? ' ' : '';
    if (lineState.inDouble) {
      lines[i] += `${sep}[REDACTED]"`;
    } else if (lineState.inSingle) {
      lines[i] += `${sep}[REDACTED]'`;
    } else {
      lines[i] += `${sep}"[REDACTED]"`;
    }
  }
  const cleaned = lines.join(' ');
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
