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
const BALANCED_SENSITIVE_KEY_PATTERN = `(?:\\\\"${SENSITIVE_KEYS_GROUP}\\\\"|"${SENSITIVE_KEYS_GROUP}"|\\\\'${SENSITIVE_KEYS_GROUP}\\\\'|'${SENSITIVE_KEYS_GROUP}'|${SENSITIVE_KEYS_GROUP})`;
const KV_PREFIX_RE = new RegExp(`(?<![A-Za-z0-9_])(${BALANCED_SENSITIVE_KEY_PATTERN}[ \\t]*[:=][ \\t]*)`, 'gi');
const SENSITIVE_ASSIGN_START_RE = new RegExp(`^${BALANCED_SENSITIVE_KEY_PATTERN}[ \\t]*[:=]`, 'i');
const COOKIE_KEY_PREFIX_RE = /\bcookie\b/i;
const REDACTED_MARKER_RE = /^(?:\\"\[REDACTED\]\\"|"\[REDACTED\]"|\\'\[REDACTED\]\\'|'\[REDACTED\]'|\[REDACTED\](?=$|[\s,;<>\]})"']))/;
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

function advanceScanState(text, from, to, state) {
  for (let i = from; i < to; i += 1) {
    const ch = text[i];
    if (ch === '\r' || ch === '\n') {
      state.inDouble = false;
      state.inSingle = false;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 < to && text[i + 1] !== '\r' && text[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '"') {
      if (!state.inSingle) state.inDouble = !state.inDouble;
      continue;
    }
    if (ch === "'") {
      if (state.inDouble) continue;
      const isWordApostrophe = i > 0
        && i + 1 < text.length
        && /[A-Za-z]/.test(text[i - 1])
        && /[A-Za-z]/.test(text[i + 1]);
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

function findUnescapedQuoteOnLine(str, quoteChar, startIdx, lineEnd) {
  for (let i = startIdx; i < lineEnd; i += 1) {
    const ch = str[i];
    if (ch === '\\') {
      if (i + 1 < lineEnd) i += 1;
      continue;
    }
    if (ch === quoteChar) return i;
  }
  return -1;
}

function findEscapedQuotedEnd(str, quoteChar, outerQuote = '') {
  for (let i = 2; i < str.length; i += 1) {
    if (str[i] !== quoteChar) continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && str[j] === '\\'; j -= 1) slashes += 1;
    if (slashes % 2 === 0) {
      if (outerQuote && quoteChar === outerQuote) {
        return { endIdx: i, closed: false };
      }
      continue;
    }
    if (slashes % 4 === 1) {
      return { endIdx: i + 1, closed: true };
    }
  }
  return { endIdx: str.length, closed: false };
}

const COOKIE_QUOTED_MARKER_RE = /^(?:\\"\[REDACTED\]\\"|"\[REDACTED\]"|\\'\[REDACTED\]\\'|'\[REDACTED\]')/;
const TRAILING_EMPTY_SENSITIVE_KV_RE = new RegExp(`(?<![A-Za-z0-9_])(${BALANCED_SENSITIVE_KEY_PATTERN}[ \\t]*[:=])$`, 'i');
const JSON_QUOTED_KEY_PREFIX_RE = /^(?:\\"[^"\r\n]+\\"|"[^"\r\n]+"|\\'[^'\r\n]+\\'|'[^'\r\n]+')/;
const COOKIE_UNFOLD_LINE_RE = /(?<![A-Za-z0-9_])cookie[ \t]*[:=]/i;
const CONTAINER_CLOSE_LINE_RE = /^[ \t]*[}\])]/;
const JSON_PROP_KEY_LINE_RE = /^[ \t]*["'][^"'\r\n]+["'][ \t]*:/;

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

function consumeBalancedContainer(text, startIdx, outerQuote = '') {
  const stack = [];
  let inString = false;
  let quoteChar = '';
  let stringEscaped = false;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      let slashes = 1;
      while (i + slashes < text.length && text[i + slashes] === '\\') slashes += 1;
      const next = text[i + slashes];
      if (outerQuote && next === outerQuote) {
        if (slashes % 2 === 0) {
          return { endIdx: i + slashes, closed: false };
        }
        if (slashes % 4 === 1) {
          if (!inString) {
            inString = true;
            quoteChar = outerQuote;
            stringEscaped = true;
          } else if (stringEscaped && quoteChar === outerQuote) {
            inString = false;
            quoteChar = '';
            stringEscaped = false;
          }
        }
        i += slashes;
        continue;
      }
      if (inString) {
        i += (slashes % 2 === 1 && i + slashes < text.length) ? slashes : slashes - 1;
        continue;
      }
      i += slashes - 1;
      continue;
    }
    if (inString) {
      if (stringEscaped && outerQuote && ch === outerQuote) {
        return { endIdx: i, closed: false };
      }
      if (!stringEscaped && ch === quoteChar) {
        inString = false;
        quoteChar = '';
      }
      continue;
    }
    if (outerQuote && ch === outerQuote) {
      return { endIdx: i, closed: false };
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
      stringEscaped = false;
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

function findLineEnd(text, from) {
  let i = from;
  while (i < text.length && text[i] !== '\r' && text[i] !== '\n') i += 1;
  return i;
}

function findNextNonEmptyLineStart(text, lineEnd) {
  let i = lineEnd;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    return i;
  }
  return -1;
}

function resolveCrossLineScalarReplacement(text, valStart, { isCookie, keyIndent, keyLineState, isJsonColonKey, outerQuote = '' }) {
  const valLineEnd = findLineEnd(text, valStart);
  const valSlice = text.slice(valStart, valLineEnd);
  if (!valSlice) return null;
  const valIndent = getLineIndentAt(text, valStart);
  const first = valSlice[0];

  // Case A0: shared escaped quoted scalar value (e.g. note="token=\n  \"DEMO_A\"")
  if (first === '\\' && (valSlice[1] === '"' || valSlice[1] === "'")) {
    const q = valSlice[1];
    const { endIdx, closed } = findEscapedQuotedEnd(valSlice, q, outerQuote);
    if (closed && /^[ \t]*:/.test(valSlice.slice(endIdx))) {
      return null; // Next escaped JSON property key
    }
    if (isCookie && closed && !isCookieStandaloneEnd(valSlice, endIdx, keyLineState)) {
      const { endRel, foundOuterClose } = consumeCookieValue(valSlice, keyLineState);
      const effOuter = outerQuote || (keyLineState.inDouble ? '"' : (keyLineState.inSingle ? "'" : ''));
      const replacement = effOuter ? (foundOuterClose ? '[REDACTED]' : `[REDACTED]${effOuter}`) : '"[REDACTED]"';
      return { replacement, endIdx: valStart + endRel };
    }
    return { replacement: `\\${q}[REDACTED]\\${q}`, endIdx: valStart + endIdx };
  }

  // Case A: cross-line quoted value (embedded / truncated JSON; does not require deeper indent)
  if (first === '"' || first === "'") {
    const closeIdx = findUnescapedQuote(valSlice, first, 1);
    if (closeIdx > 0 && /^[ \t]*:/.test(valSlice.slice(closeIdx + 1))) {
      return null; // Next JSON property key, not a value for the preceding key
    }
    if (isCookie && closeIdx > 0 && !isCookieStandaloneEnd(valSlice, closeIdx + 1, keyLineState)) {
      const { endRel, foundOuterClose } = consumeCookieValue(valSlice, keyLineState);
      const outerQuote = keyLineState.inDouble ? '"' : (keyLineState.inSingle ? "'" : '');
      const replacement = outerQuote ? (foundOuterClose ? '[REDACTED]' : `[REDACTED]${outerQuote}`) : '"[REDACTED]"';
      return { replacement, endIdx: valStart + endRel };
    }
    if (closeIdx > 0) {
      return { replacement: `${first}[REDACTED]${first}`, endIdx: valStart + closeIdx + 1 };
    }
    return { replacement: `${first}[REDACTED]${first}`, endIdx: valLineEnd };
  }

  // Case B: strictly deeper indented unquoted continuation value,
  // plus equal-indent embedded JSON primitives (e.g. "password":\n  123456,)
  const isEqualIndentJsonPrimitive = isJsonColonKey
    && valIndent >= keyIndent
    && /^[A-Za-z0-9._+/=-]+(?=$|[ \t]*[,}\]])/.test(valSlice)
    && !REDACTED_MARKER_RE.test(valSlice);
  if (valIndent <= keyIndent && !isEqualIndentJsonPrimitive) return null;
  if (first === '}' || first === ']' || first === ')') return null;
  if (!isCookie) {
    if (SENSITIVE_ASSIGN_START_RE.test(valSlice)) return null;
    if (REDACTED_MARKER_RE.test(valSlice)) return null;
  } else {
    const qm = COOKIE_QUOTED_MARKER_RE.exec(valSlice);
    if (qm && isCookieStandaloneEnd(valSlice, qm[0].length, keyLineState)) return null;
  }

  if (isCookie && !isEqualIndentJsonPrimitive) {
    const { endRel, foundOuterClose } = consumeCookieValue(valSlice, keyLineState);
    const outerQuote = keyLineState.inDouble ? '"' : (keyLineState.inSingle ? "'" : '');
    const replacement = outerQuote ? (foundOuterClose ? '[REDACTED]' : `[REDACTED]${outerQuote}`) : '"[REDACTED]"';
    return { replacement, endIdx: valStart + endRel };
  }
  const stopIdx = valSlice.search(UNQUOTED_STOP_RE);
  const endRel = stopIdx === -1 ? valSlice.length : stopIdx;
  return { replacement: isCookie ? '"[REDACTED]"' : '[REDACTED]', endIdx: valStart + endRel };
}

function redactKvUnified(text, { jsonDepth = 0, _stats = null } = {}) {
  if (!text) return text;
  let out = '';
  let cursor = 0;
  let cachedLineEnd = -1;
  let nextKvMatch = null;
  let nextKvFrom = -1;
  let nextQuoteIdx = -1;
  let nextQuoteFrom = -1;

  const getLineEnd = (pos) => {
    if (pos > cachedLineEnd) {
      if (_stats) _stats.lineEndCalls += 1;
      cachedLineEnd = findLineEnd(text, pos);
    }
    return cachedLineEnd;
  };
  const getNextKv = (pos) => {
    if (nextKvFrom >= 0 && nextKvFrom <= pos && (nextKvMatch === null || nextKvMatch.index >= pos)) {
      return nextKvMatch;
    }
    if (_stats) _stats.kvExecCalls += 1;
    KV_PREFIX_RE.lastIndex = pos;
    nextKvMatch = KV_PREFIX_RE.exec(text);
    nextKvFrom = pos;
    return nextKvMatch;
  };
  const getNextQuote = (pos) => {
    if (nextQuoteFrom >= 0 && nextQuoteFrom <= pos && (nextQuoteIdx === -1 || nextQuoteIdx >= pos)) {
      return nextQuoteIdx;
    }
    if (_stats) _stats.quoteSearchCalls += 1;
    nextQuoteIdx = text.indexOf('"', pos);
    nextQuoteFrom = pos;
    return nextQuoteIdx;
  };

  const scanState = { inDouble: false, inSingle: false, outerBraces: 0, outerBrackets: 0, outerParens: 0 };
  while (cursor < text.length) {
    const match = getNextKv(cursor);
    const limit = match ? match.index : text.length;

    // Layer 1: decode same-line escaped JSON string literals (including after closing outer quotes)
    if (jsonDepth < 4 && cursor < limit) {
      let qSearch = cursor;
      const tempState = { ...scanState };
      let strippedLiteral = false;
      while (qSearch < limit) {
        const qIdx = getNextQuote(qSearch);
        if (qIdx === -1 || qIdx >= limit) break;
        let preSlashes = 0;
        for (let k = qIdx - 1; k >= qSearch && text[k] === '\\'; k -= 1) preSlashes += 1;
        if (preSlashes % 2 === 1) {
          advanceScanState(text, qSearch, qIdx + 1, tempState);
          qSearch = qIdx + 1;
          continue;
        }
        advanceScanState(text, qSearch, qIdx, tempState);
        if (tempState.inSingle || tempState.inDouble) {
          advanceScanState(text, qIdx, qIdx + 1, tempState);
          qSearch = qIdx + 1;
          continue;
        }
        const qLineEnd = getLineEnd(qIdx);
        const closeIdx = findUnescapedQuoteOnLine(text, '"', qIdx + 1, qLineEnd);
        if (closeIdx === -1) {
          const rawTail = text.slice(qIdx, qLineEnd);
          const trailingMatch = TRAILING_EMPTY_SENSITIVE_KV_RE.exec(rawTail.trimEnd());
          const hasFollowingLine = trailingMatch ? findNextNonEmptyLineStart(text, qLineEnd) >= 0 : false;
          if (trailingMatch && hasFollowingLine) {
            const rawHead = rawTail.slice(0, trailingMatch.index);
            if (rawHead.includes('\\"')) {
              const safeHead = rawHead.replace(/\\+$/, (m) => (m.length % 2 === 1 ? m.slice(0, -1) : m));
              try {
                const decodedHead = JSON.parse(`${safeHead}"`);
                if (typeof decodedHead === 'string') {
                  const redactedHead = redactSensitiveText(decodedHead, { jsonDepth: jsonDepth + 1 });
                  if (redactedHead !== decodedHead) {
                    advanceScanState(text, cursor, qIdx, scanState);
                    out += text.slice(cursor, qIdx);
                    out += JSON.stringify(redactedHead).slice(0, -1);
                    scanState.inDouble = true;
                    scanState.inSingle = false;
                    cursor = qIdx + trailingMatch.index;
                    strippedLiteral = true;
                    break;
                  }
                }
              } catch { /* fall through without closing outer quote */ }
            }
            break;
          }
          if (rawTail.includes('\\"')) {
            const safeTail = rawTail.replace(/\\+$/, (m) => (m.length % 2 === 1 ? m.slice(0, -1) : m));
            try {
              const decoded = JSON.parse(`${safeTail}"`);
              if (typeof decoded === 'string') {
                const redactedInner = redactSensitiveText(decoded, { jsonDepth: jsonDepth + 1 });
                if (redactedInner !== decoded) {
                  advanceScanState(text, cursor, qIdx, scanState);
                  out += text.slice(cursor, qIdx);
                  out += JSON.stringify(redactedInner);
                  cursor = qLineEnd;
                  strippedLiteral = true;
                  break;
                }
              }
            } catch { /* fall through */ }
          }
          if (qLineEnd >= limit) break;
          advanceScanState(text, qIdx, qLineEnd + 1, tempState);
          qSearch = qLineEnd + 1;
          continue;
        }
        const rawLiteral = text.slice(qIdx, closeIdx + 1);
        if (!rawLiteral.includes('\\')) {
          if (closeIdx < limit) {
            advanceScanState(text, qIdx, closeIdx + 1, tempState);
            qSearch = closeIdx + 1;
            continue;
          }
          break;
        }
        try {
          const decoded = JSON.parse(rawLiteral);
          if (typeof decoded === 'string') {
            const redactedInner = redactSensitiveText(decoded, { jsonDepth: jsonDepth + 1 });
            advanceScanState(text, cursor, qIdx, scanState);
            out += text.slice(cursor, qIdx);
            out += redactedInner === decoded ? rawLiteral : JSON.stringify(redactedInner);
            cursor = closeIdx + 1;
            strippedLiteral = true;
            break;
          }
        } catch {
          // Invalid JSON string escape; fall through to unified scanner.
        }
        if (closeIdx < limit) {
          advanceScanState(text, qIdx, closeIdx + 1, tempState);
          qSearch = closeIdx + 1;
          continue;
        }
        break;
      }
      if (strippedLiteral) continue;
    }

    if (!match) {
      out += text.slice(cursor);
      break;
    }
    const prefix = match[1];
    const start = match.index;
    const keyEnd = start + prefix.length;
    advanceScanState(text, cursor, keyEnd, scanState);
    out += text.slice(cursor, keyEnd);

    const lineEnd = getLineEnd(keyEnd);
    const rawRestOfLine = text.slice(keyEnd, lineEnd);
    const inQuote = scanState.inDouble || scanState.inSingle;
    const outerQuote = scanState.inDouble ? '"' : (scanState.inSingle ? "'" : '');
    const isCookie = COOKIE_KEY_PREFIX_RE.test(prefix);
    const isJsonQuotedKey = JSON_QUOTED_KEY_PREFIX_RE.test(prefix);
    const isJsonColonKey = isJsonQuotedKey && prefix.trimEnd().endsWith(':');

    // Allow serialized literal \r / \n / \t whitespace before any scalar, escaped quote, quote, or container value
    let effKeyEnd = keyEnd;
    let restOfLine = rawRestOfLine;
    const escWsMatch = /^(?:\\[rnt]|[ \t])+/.exec(rawRestOfLine);
    if (escWsMatch && /\\[rnt]/.test(escWsMatch[0])) {
      const afterEsc = rawRestOfLine.slice(escWsMatch[0].length);
      if (afterEsc && !KV_DELIM_SET.has(afterEsc[0]) && (isCookie || !SENSITIVE_ASSIGN_START_RE.test(afterEsc))) {
        out += escWsMatch[0];
        effKeyEnd = keyEnd + escWsMatch[0].length;
        restOfLine = afterEsc;
      }
    }

    // Branch 1: Cookie takes highest priority and owns its whole span (never split by inner token=[...]).
    if (isCookie) {
      // (1a) Empty line-end Cookie: inspect next non-empty line for cross-line container or scalar value
      if (restOfLine === '') {
        const valStart = findNextNonEmptyLineStart(text, lineEnd);
        if (valStart >= 0) {
          const keyIndent = getLineIndentAt(text, start);
          const valLineIndent = getLineIndentAt(text, valStart);
          if (
            (text[valStart] === '{' || text[valStart] === '[') &&
            !text.startsWith('[REDACTED]', valStart) &&
            (isJsonQuotedKey || valLineIndent > keyIndent || isStructuredContainerStart(text, valStart))
          ) {
            const { endIdx } = consumeBalancedContainer(text, valStart, outerQuote);
            let finalEnd = endIdx;
            const afterEnd = text.slice(endIdx, getLineEnd(endIdx));
            const containerScanState = { ...scanState, inDouble: false, inSingle: false };
            if (!isCookieStandaloneEnd(afterEnd, 0, containerScanState)) {
              const { endRel } = consumeCookieValue(afterEnd, containerScanState);
              finalEnd = endIdx + endRel;
            }
            out += text.slice(effKeyEnd, valStart);
            out += inQuote ? '[REDACTED]' : '"[REDACTED]"';
            scanState.inDouble = false;
            scanState.inSingle = false;
            cursor = finalEnd;
            continue;
          }
          const keyLineState = { ...scanState, inDouble: false, inSingle: false };
          const cross = resolveCrossLineScalarReplacement(text, valStart, { isCookie: true, keyIndent, keyLineState, isJsonColonKey, outerQuote });
          if (cross) {
            out += text.slice(effKeyEnd, valStart);
            out += cross.replacement;
            scanState.inDouble = false;
            scanState.inSingle = false;
            cursor = cross.endIdx;
            continue;
          }
        }
        cursor = effKeyEnd;
        continue;
      }
      // (1b) Paired outer boundary
      if (isPairedOuterCookieTerminator(restOfLine[0], scanState)) {
        cursor = effKeyEnd;
        continue;
      }
      // (1c) Idempotent already-redacted Cookie marker
      if (!inQuote) {
        const qm = COOKIE_QUOTED_MARKER_RE.exec(restOfLine);
        if (qm && isCookieStandaloneEnd(restOfLine, qm[0].length, scanState)) {
          out += qm[0];
          cursor = effKeyEnd + qm[0].length;
          continue;
        }
      } else {
        const qm = COOKIE_QUOTED_MARKER_RE.exec(restOfLine);
        if (qm && qm[0].startsWith('\\') && isCookieStandaloneEnd(restOfLine, qm[0].length, scanState)) {
          out += qm[0];
          cursor = effKeyEnd + qm[0].length;
          continue;
        }
        if (restOfLine.startsWith('[REDACTED]') && (restOfLine[10] ?? '') === outerQuote) {
          out += '[REDACTED]';
          cursor = effKeyEnd + 10;
          continue;
        }
      }
      // (1d) Same-line JSON quoted-key container value (non-JSON Cookie like `Cookie: [1]; sid=...` falls through to 1f)
      if (!inQuote && isJsonQuotedKey && (restOfLine[0] === '{' || restOfLine[0] === '[') && !restOfLine.startsWith('[REDACTED]')) {
        const { endIdx } = consumeBalancedContainer(text, effKeyEnd, '');
        let finalEnd = endIdx;
        const afterEnd = text.slice(endIdx, getLineEnd(endIdx));
        if (!isCookieStandaloneEnd(afterEnd, 0, scanState)) {
          const { endRel } = consumeCookieValue(afterEnd, scanState);
          finalEnd = endIdx + endRel;
        }
        out += '"[REDACTED]"';
        cursor = finalEnd;
        continue;
      }
      // (1e) Same-line standalone (or escaped) quoted Cookie; ';' after optional hws falls through to (1f)
      if (restOfLine[0] === '\\' && (restOfLine[1] === '"' || restOfLine[1] === "'")) {
        const q = restOfLine[1];
        const { endIdx, closed } = findEscapedQuotedEnd(restOfLine, q, outerQuote);
        if (closed && isCookieStandaloneEnd(restOfLine, endIdx, scanState)) {
          out += `\\${q}[REDACTED]\\${q}`;
          cursor = effKeyEnd + endIdx;
          continue;
        }
      }
      if (!inQuote && (restOfLine[0] === '"' || restOfLine[0] === "'")) {
        const closeIdx = findUnescapedQuote(restOfLine, restOfLine[0], 1);
        if (closeIdx > 0 && isCookieStandaloneEnd(restOfLine, closeIdx + 1, scanState)) {
          out += `${restOfLine[0]}[REDACTED]${restOfLine[0]}`;
          cursor = effKeyEnd + closeIdx + 1;
          continue;
        }
      }
      // (1f) Default full Cookie consumption without ever injecting quotes inside an outer quote
      const { endRel, foundOuterClose } = consumeCookieValue(restOfLine, scanState);
      if (inQuote) {
        out += foundOuterClose ? '[REDACTED]' : `[REDACTED]${outerQuote}`;
      } else {
        out += '"[REDACTED]"';
      }
      cursor = effKeyEnd + endRel;
      continue;
    }

    // Branch 2: Non-Cookie sensitive key
    // (2a) Already-redacted marker
    const markerMatch = REDACTED_MARKER_RE.exec(restOfLine);
    if (markerMatch) {
      out += markerMatch[0];
      cursor = effKeyEnd + markerMatch[0].length;
      continue;
    }
    // (2b) Empty line-end non-Cookie key: inspect next non-empty line for cross-line container or scalar value
    if (restOfLine === '') {
      const valStart = findNextNonEmptyLineStart(text, lineEnd);
      if (valStart >= 0) {
        const keyIndent = getLineIndentAt(text, start);
        const valLineIndent = getLineIndentAt(text, valStart);
        if (
          (text[valStart] === '{' || text[valStart] === '[') &&
          !text.startsWith('[REDACTED]', valStart) &&
          (isJsonQuotedKey || valLineIndent > keyIndent || isStructuredContainerStart(text, valStart))
        ) {
          const { endIdx } = consumeBalancedContainer(text, valStart, outerQuote);
          out += text.slice(effKeyEnd, valStart);
          out += inQuote ? '[REDACTED]' : '"[REDACTED]"';
          scanState.inDouble = false;
          scanState.inSingle = false;
          cursor = endIdx;
          continue;
        }
        const keyLineState = { ...scanState, inDouble: false, inSingle: false };
        const cross = resolveCrossLineScalarReplacement(text, valStart, { isCookie: false, keyIndent, keyLineState, isJsonColonKey, outerQuote });
        if (cross) {
          out += text.slice(effKeyEnd, valStart);
          out += cross.replacement;
          scanState.inDouble = false;
          scanState.inSingle = false;
          cursor = cross.endIdx;
          continue;
        }
      }
      cursor = effKeyEnd;
      continue;
    }
    // (2c) Same-line delimiter or adjacent sensitive assignment yield
    if (KV_DELIM_SET.has(restOfLine[0]) || SENSITIVE_ASSIGN_START_RE.test(restOfLine)) {
      cursor = effKeyEnd;
      continue;
    }
    // (2d) Same-line quoted value (escaped quote inside outer quote, or standard quote respecting outer close)
    const first = restOfLine[0];
    if (first === '\\' && (restOfLine[1] === '"' || restOfLine[1] === "'")) {
      const q = restOfLine[1];
      const { endIdx } = findEscapedQuotedEnd(restOfLine, q, outerQuote);
      out += `\\${q}[REDACTED]\\${q}`;
      cursor = effKeyEnd + endIdx;
      continue;
    }
    if (first === '"' || first === "'") {
      const nextCh = restOfLine[1] ?? '';
      const inOuterQuote = first === '"' ? scanState.inDouble : scanState.inSingle;
      const isClosingOuterQuote =
        restOfLine.length === 1 ||
        (inOuterQuote && (nextCh === '' || /[\s,;<>\]})]/.test(nextCh)));
      if (isClosingOuterQuote) {
        out += first;
        if (first === '"') scanState.inDouble = !scanState.inDouble;
        else scanState.inSingle = !scanState.inSingle;
        cursor = effKeyEnd + 1;
        continue;
      }
      const closeIdx = findUnescapedQuote(restOfLine, first, 1);
      if (closeIdx > 0) {
        out += `${first}[REDACTED]${first}`;
        cursor = effKeyEnd + closeIdx + 1;
      } else {
        out += `${first}[REDACTED]${first}`;
        cursor = lineEnd;
      }
      continue;
    }
    // (2e) Same-line container value (never inject quotes inside an outer quote)
    if ((first === '{' || first === '[') && !restOfLine.startsWith('[REDACTED]')) {
      const { endIdx } = consumeBalancedContainer(text, effKeyEnd, outerQuote);
      out += inQuote ? '[REDACTED]' : '"[REDACTED]"';
      cursor = endIdx;
      continue;
    }
    // (2f) Same-line unquoted scalar value
    const scanOffset = restOfLine.startsWith('[REDACTED]') ? 10 : 0;
    const stopIdx = restOfLine.slice(scanOffset).search(UNQUOTED_STOP_RE);
    const endRel = stopIdx === -1 ? restOfLine.length : scanOffset + stopIdx;
    out += '[REDACTED]';
    cursor = effKeyEnd + endRel;
  }
  return out;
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

export function redactSensitiveText(value, { jsonDepth = 0, _stats = null } = {}) {
  if (value === null || value === undefined) return '';
  let text = String(value).replace(CTRL_MULTILINE_RE, '');
  if (!text) return '';

  // Layer 0: Valid whole JSON containers (multiline, containing any escape, or nested sensitive containers)
  // and encoded JSON string literals (up to 4 encoding layers)
  if (jsonDepth < 4) {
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
          (/[\r\n\\]/.test(trimmed) || hasSensitiveContainerValue(parsed))
        ) {
          const origJson = JSON.stringify(parsed);
          const redactedObj = redactValueInternal(parsed, 0, 24, jsonDepth + 1);
          const redactedJson = JSON.stringify(redactedObj);
          if (redactedJson !== origJson) return redactedJson;
        }
      } catch {
        // Not valid JSON; fall through to unified single-pass scanner.
      }
    } else if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 && trimmed.includes('\\')) {
      try {
        const parsedStr = JSON.parse(trimmed);
        if (typeof parsedStr === 'string') {
          const redactedStr = redactSensitiveText(parsedStr, { jsonDepth: jsonDepth + 1 });
          if (redactedStr !== parsedStr) return JSON.stringify(redactedStr);
        }
      } catch {
        // Not a valid JSON string literal; fall through to unified single-pass scanner.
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

  // Stage 2: unfold contiguous deeper-indented Cookie continuations
  text = unfoldCookieContinuations(text);
  // Stage 3: single-pass left-to-right unified Cookie/container/KV scanner (with Layer 1 escaped literal decode)
  return redactKvUnified(text, { jsonDepth, _stats });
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
