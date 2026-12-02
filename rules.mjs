// comment-lint rules: finds the breaches of the code-comment rules that a program can check.
//
// What it is for: the comment rules (no ticket numbers, no dates, no history, no deferred work, English only,
// test names that describe behaviour, a docstring on every function with logic) are cheap to break and
// expensive to find by reading. This module reads a source file, separates its comments from its code with a
// small lexer per language family, and reports each breach with a 1-based line, a rule id and a short excerpt.
// The command-line scanner and the edit hook both import it, so they always agree on what a breach is.
//
// How it works, in three layers:
//   1. A lexer per family (C-like, hash, markup, batch) walks the text once. It records every comment, every
//      string literal, and a list of ranges to blank. Strings are skipped, so a hash sign or two slashes inside
//      a string never starts a comment.
//   2. Comment rules run on the recorded comments only. Test-name rules run on test titles found in the masked
//      code. Missing-doc runs on the functions found in the masked code (comments and string contents replaced
//      by spaces, so braces and keywords inside them cannot confuse the matching).
//   3. newViolations compares two versions of a file as multisets, so moving a faulty comment is not adding one.

import fs from 'node:fs';
import path from 'node:path';

/** Every rule id, in the order used by reports. */
export const RULES = ['issue-ref', 'date', 'history', 'todo', 'non-english', 'test-name', 'missing-doc'];

const EXCERPT_MAX = 120;

// ---------------------------------------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------------------------------------

const BY_EXT = new Map();
const BY_BASENAME = new Map();

/** Registers a language descriptor for a list of extensions. */
function register(family, name, exts, extra = {}) {
  for (const e of exts) BY_EXT.set(e, { family, name, ...extra });
}

register('clike', 'js', ['.js', '.mjs', '.cjs'], { regex: true, template: true });
register('clike', 'js', ['.jsx'], { regex: true, template: true, jsxUrl: true });
register('clike', 'ts', ['.ts'], { regex: true, template: true });
register('clike', 'ts', ['.tsx'], { regex: true, template: true, jsxUrl: true });
register('clike', 'go', ['.go'], { rawBacktick: true });
register('clike', 'cs', ['.cs'], { csharp: true, triple: true });
register('clike', 'cpp', ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.inl'], { cppRaw: true, digitSep: true });
register('clike', 'java', ['.java'], { triple: true });
register('clike', 'rust', ['.rs'], { rust: true, nestedBlock: true });
register('clike', 'kotlin', ['.kt'], { triple: true, nestedBlock: true });
register('clike', 'swift', ['.swift'], { triple: true, nestedBlock: true });
register('clike', 'css', ['.css'], { lineComments: false, cssUrl: true });
register('clike', 'scss', ['.scss', '.less'], { cssUrl: true });

register('hash', 'py', ['.py'], { quotes: '\'"', escSingle: '\\', escDouble: '\\', triple: true, multiline: false });
register('hash', 'sh', ['.sh', '.bash'], { quotes: '\'"', escSingle: null, escDouble: '\\', multiline: true });
register('hash', 'ps1', ['.ps1'], { quotes: '\'"', escSingle: null, escDouble: '`', multiline: true, powershell: true });
register('hash', 'yaml', ['.yml', '.yaml'], { quotes: '\'"', escSingle: null, escDouble: '\\', multiline: false, yaml: true });
register('hash', 'toml', ['.toml'], { quotes: '\'"', escSingle: null, escDouble: '\\', multiline: false, triple: true });
register('hash', 'ruby', ['.rb'], { quotes: '\'"', escSingle: '\\', escDouble: '\\', multiline: true });
register('hash', 'r', ['.r'], { quotes: '\'"', escSingle: '\\', escDouble: '\\', multiline: true });
register('hash', 'perl', ['.pl'], { quotes: '\'"', escSingle: '\\', escDouble: '\\', multiline: true });
register('hash', 'cmake', ['.cmake'], { quotes: '"', escSingle: null, escDouble: '\\', multiline: true, cmake: true });

register('markup', 'markup', ['.xml', '.xaml', '.xsd', '.csproj', '.props', '.targets', '.resx']);
register('markup', 'markup', ['.html', '.htm', '.svg', '.vue'], { embedded: true });
register('batch', 'batch', ['.bat', '.cmd']);

BY_BASENAME.set('makefile', { family: 'hash', name: 'make', quotes: '', multiline: false });
BY_BASENAME.set('gnumakefile', { family: 'hash', name: 'make', quotes: '', multiline: false });
BY_BASENAME.set('dockerfile', { family: 'hash', name: 'docker', quotes: '', multiline: false, lineStartOnly: true });
BY_BASENAME.set('cmakelists.txt', { family: 'hash', name: 'cmake', quotes: '"', escSingle: null, escDouble: '\\', multiline: true, cmake: true });

/** Returns the language descriptor for a path, or null when the file is not scanned. */
function langOf(filePath) {
  const base = String(filePath).split(/[\\/]/).pop().toLowerCase();
  if (/\.min\./.test(base)) return null;
  if (BY_BASENAME.has(base)) return BY_BASENAME.get(base);
  if (base.startsWith('dockerfile.')) return BY_BASENAME.get('dockerfile');
  const ext = path.extname(base);
  return BY_EXT.get(ext) || null;
}

/** Whether the file extension or name is one the linter reads. */
export function isScanned(filePath) {
  return langOf(filePath) !== null;
}

/** The short language label used in scan summaries, or null for an unscanned file. */
export function languageOf(filePath) {
  const info = langOf(filePath);
  return info ? info.name : null;
}

// ---------------------------------------------------------------------------------------------------------
// Lexing context
// ---------------------------------------------------------------------------------------------------------

/** Builds the shared state of one lexing run: the text, its line index and the recorded comments and strings. */
function makeContext(text) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  return { text, lineStarts, comments: [], strings: [], stringAt: new Map(), docstrings: [], blanks: [] };
}

/** The 1-based line number of a character offset, by binary search on the line index. */
function lineOf(ctx, offset) {
  const ls = ctx.lineStarts;
  let lo = 0;
  let hi = ls.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ls[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** The raw text of a 1-based line without its line terminator. */
function lineText(ctx, line) {
  const start = ctx.lineStarts[line - 1];
  let end = line < ctx.lineStarts.length ? ctx.lineStarts[line] - 1 : ctx.text.length;
  if (end > start && ctx.text[end - 1] === '\r') end--;
  return ctx.text.slice(start, end);
}

/** Whether only blanks sit between the start of the line and the offset. */
function startsLine(ctx, offset) {
  const ls = ctx.lineStarts[lineOf(ctx, offset) - 1];
  return /^[ \t]*$/.test(ctx.text.slice(ls, offset));
}

/** Index of the next line break at or after `from`, or the limit when there is none. */
function lineEnd(text, from, limit = text.length) {
  const j = text.indexOf('\n', from);
  return j < 0 || j > limit ? limit : j;
}

/**
 * Records one comment. `bodyLines` are the cleaned text lines; the first one sits on the line of `start`.
 * Blanks the whole comment in the masked text.
 */
function addComment(ctx, kind, start, end, bodyLines, extra = {}) {
  const line = lineOf(ctx, start);
  ctx.comments.push({
    kind,
    start,
    end,
    line,
    endLine: lineOf(ctx, Math.max(start, end - 1)),
    lines: bodyLines.map((text, k) => ({ line: line + k, text })),
    fullLine: startsLine(ctx, start),
    ...extra,
  });
  ctx.blanks.push([start, end]);
}

/** Records a string literal and blanks its inside, keeping the delimiters in the masked text. */
function addString(ctx, start, end, valueStart, valueEnd) {
  const rec = { start, end, valueStart, valueEnd, value: ctx.text.slice(valueStart, valueEnd), line: lineOf(ctx, start) };
  ctx.strings.push(rec);
  ctx.stringAt.set(start, rec);
  if (valueEnd > valueStart) ctx.blanks.push([valueStart, valueEnd]);
  return rec;
}

/** Splits a comment body on line breaks, stripping the comment decoration of each line. */
function splitBody(body, strip) {
  return body.split('\n').map((l) => strip(l.replace(/\r$/, '')).trim());
}

// ---------------------------------------------------------------------------------------------------------
// C-like lexer
// ---------------------------------------------------------------------------------------------------------

const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'yield', 'await', 'else', 'do']);
const ID_START = /[A-Za-z_$\u0080-￿]/;
const ID_PART = /[\w$\u0080-￿]/;

/** Reads a line comment starting at `i`; returns the index after it. */
function takeLineComment(ctx, i, end) {
  const t = ctx.text;
  let e = lineEnd(t, i, end);
  const stop = e;
  if (e > i && t[e - 1] === '\r') e--;
  const raw = t.slice(i + 2, e);
  addComment(ctx, 'line', i, e, [raw.replace(/^[/!]*/, '').trim()], { isDoc: raw.startsWith('/') && !raw.startsWith('//') });
  return stop;
}

/** Reads a block comment starting at `i` (nested blocks when the language nests them); returns the index after it. */
function takeBlockComment(ctx, i, end, nested) {
  const t = ctx.text;
  let depth = 1;
  let j = i + 2;
  while (j < end && depth > 0) {
    if (t[j] === '*' && t[j + 1] === '/') {
      depth--;
      j += 2;
    } else if (nested && t[j] === '/' && t[j + 1] === '*') {
      depth++;
      j += 2;
    } else j++;
  }
  const closed = depth === 0;
  const innerEnd = closed ? j - 2 : j;
  const inner = t.slice(i + 2, innerEnd);
  const lines = splitBody(inner, (l) => l.replace(/^\s*\*?\s?/, ''));
  addComment(ctx, 'block', i, j, lines, { isDoc: t[i + 2] === '*' && t[i + 3] !== '/' });
  return j;
}

/** Scans a quoted string with backslash escapes; stops at an unescaped line break unless `multiline`. */
function scanQuoted(ctx, i, end, q, multiline = false) {
  const t = ctx.text;
  let j = i + 1;
  while (j < end) {
    const ch = t[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === q) {
      addString(ctx, i, j + 1, i + 1, j);
      return j + 1;
    }
    if (ch === '\n' && !multiline) break;
    j++;
  }
  const stop = Math.min(j, end);
  addString(ctx, i, stop, i + 1, stop);
  return stop;
}

/** Scans a string that ends at the next closing delimiter, with no escapes (Go raw, C++ raw, triple quotes). */
function scanDelimited(ctx, start, openLen, closer, end) {
  const t = ctx.text;
  const close = t.indexOf(closer, start + openLen);
  const e = close < 0 || close + closer.length > end ? end : close + closer.length;
  const valueEnd = close < 0 || close + closer.length > end ? end : close;
  addString(ctx, start, e, start + openLen, valueEnd);
  return e;
}

/** Scans a C# verbatim string whose opening quote is at `q`: a doubled quote is one quote. */
function scanVerbatim(ctx, start, q, end) {
  const t = ctx.text;
  let j = q + 1;
  while (j < end) {
    if (t[j] === '"') {
      if (t[j + 1] === '"') {
        j += 2;
        continue;
      }
      addString(ctx, start, j + 1, q + 1, j);
      return j + 1;
    }
    j++;
  }
  addString(ctx, start, end, q + 1, end);
  return end;
}

/**
 * Scans a JavaScript template literal. Text parts are blanked; each `${...}` hole is lexed as code (so comments
 * and nested templates inside it are seen) by a recursive call that stops at the matching close brace.
 */
function scanTemplate(ctx, i, end, o) {
  const t = ctx.text;
  let j = i + 1;
  let partStart = j;
  while (j < end) {
    const ch = t[j];
    if (ch === '\\') {
      j += 2;
    } else if (ch === '`') {
      if (j > partStart) ctx.blanks.push([partStart, j]);
      const rec = { start: i, end: j + 1, valueStart: i + 1, valueEnd: j, value: t.slice(i + 1, j), line: lineOf(ctx, i) };
      ctx.strings.push(rec);
      ctx.stringAt.set(i, rec);
      return j + 1;
    } else if (ch === '$' && t[j + 1] === '{') {
      if (j > partStart) ctx.blanks.push([partStart, j]);
      j = scanCLike(ctx, j + 2, end, o, true) + 1;
      partStart = j;
    } else j++;
  }
  if (end > partStart) ctx.blanks.push([partStart, end]);
  return end;
}

/** Scans a regular-expression literal at `i`; returns {end, bodyEnd} or null when it is not terminated on its line. */
function scanRegex(t, i, end) {
  let j = i + 1;
  let inClass = false;
  while (j < end) {
    const ch = t[j];
    if (ch === '\\') j += 2;
    else if (ch === '\n') return null;
    else if (inClass) {
      if (ch === ']') inClass = false;
      j++;
    } else if (ch === '[') {
      inClass = true;
      j++;
    } else if (ch === '/') {
      const bodyEnd = j;
      j++;
      while (j < end && /[a-z]/i.test(t[j])) j++;
      return { end: j, bodyEnd };
    } else j++;
  }
  return null;
}

/** Whether a slash at `i` opens a regular expression, judged by the previous significant token. */
function regexAllowed(ctx, i, prev, prevWord) {
  if (prev === '') return true;
  if (startsLine(ctx, i)) return true;
  if (prev === 'a') return REGEX_WORDS.has(prevWord);
  return '(,=:[!&|?{};}'.includes(prev);
}

/**
 * Lexes C-like code between `i` and `end`. With `nested` set it is the inside of a template hole and returns the
 * index of the unmatched close brace; otherwise it returns `end`. Tracks the previous significant token so a
 * slash can be told apart as division or as the start of a regular expression.
 */
function scanCLike(ctx, i, end, o, nested) {
  const t = ctx.text;
  let depth = 0;
  let prev = '';
  let prevWord = '';
  if (!nested && i === 0 && t.startsWith('#!')) i = lineEnd(t, 0, end);
  while (i < end) {
    const c = t[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++;
      continue;
    }
    if (c === '/') {
      const n = t[i + 1];
      const urlText = o.jsxUrl && /https?:$/.test(t.slice(Math.max(0, i - 6), i));
      if (n === '/' && o.lineComments !== false && !urlText) {
        i = takeLineComment(ctx, i, end);
        continue;
      }
      if (n === '*') {
        i = takeBlockComment(ctx, i, end, o.nestedBlock);
        continue;
      }
      if (o.regex && regexAllowed(ctx, i, prev, prevWord)) {
        const r = scanRegex(t, i, end);
        if (r) {
          if (r.bodyEnd > i + 1) ctx.blanks.push([i + 1, r.bodyEnd]);
          i = r.end;
          prev = 'a';
          prevWord = '';
          continue;
        }
      }
      prev = '/';
      i++;
      continue;
    }
    if (c === '"') {
      if (o.triple && t.startsWith('"""', i)) i = scanDelimited(ctx, i, 3, '"""', end);
      else i = scanQuoted(ctx, i, end, '"');
      prev = '"';
      continue;
    }
    if (c === "'") {
      if (o.rust) {
        if (t[i + 1] === '\\') i = scanQuoted(ctx, i, end, "'");
        else if (t[i + 2] === "'") i = scanQuoted(ctx, i, end, "'");
        else i++;
        prev = 'a';
        continue;
      }
      if (o.digitSep && prev === '0') {
        i++;
        continue;
      }
      i = scanQuoted(ctx, i, end, "'");
      prev = '"';
      continue;
    }
    if (c === '`') {
      if (o.template) {
        i = scanTemplate(ctx, i, end, o);
        prev = '"';
        continue;
      }
      if (o.rawBacktick) {
        i = scanDelimited(ctx, i, 1, '`', end);
        prev = '"';
        continue;
      }
    }
    if (o.csharp && (c === '@' || c === '$')) {
      const m = /^(?:\$@|@\$|@|\$)(?=")/.exec(t.slice(i, i + 3));
      if (m) {
        const q = i + m[0].length;
        if (t.startsWith('"""', q)) i = scanDelimited(ctx, i, m[0].length + 3, '"""', end);
        else if (m[0].includes('@')) i = scanVerbatim(ctx, i, q, end);
        else i = scanQuotedFrom(ctx, i, q, end);
        prev = '"';
        continue;
      }
    }
    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < end && ID_PART.test(t[j])) j++;
      const word = t.slice(i, j);
      if (o.cppRaw && /^(?:u8|u|U|L)?R$/.test(word) && t[j] === '"') {
        const m = /^"([^()\\\s]{0,16})\(/.exec(t.slice(j, j + 20));
        if (m) {
          i = scanDelimited(ctx, j, m[0].length, ')' + m[1] + '"', end);
          prev = '"';
          continue;
        }
      }
      if (o.rust && (word === 'r' || word === 'br')) {
        const m = /^(#*)"/.exec(t.slice(j, j + 20));
        if (m) {
          i = scanDelimited(ctx, j, m[0].length, '"' + m[1], end);
          prev = '"';
          continue;
        }
      }
      prev = 'a';
      prevWord = word;
      i = j;
      continue;
    }
    if (c >= '0' && c <= '9') {
      const re = o.digitSep ? /[0-9](?:[0-9A-Za-z_.]|'(?=[0-9A-Za-z]))*/y : /[0-9][\w.]*/y;
      re.lastIndex = i;
      const m = re.exec(t);
      i += m[0].length;
      prev = '0';
      continue;
    }
    if (o.cssUrl && c === 'u' && t.startsWith('url(', i)) {
      const k = t.indexOf(')', i);
      if (k > 0 && !/^\s*['"]/.test(t.slice(i + 4, i + 12))) {
        i = k + 1;
        prev = 'a';
        continue;
      }
    }
    if (c === '{') depth++;
    else if (c === '}') {
      if (nested && depth === 0) return i;
      depth--;
    }
    prev = c === '>' && t[i - 1] === '=' ? '=' : c;
    i++;
  }
  return end;
}

/** Scans a C# interpolated string `$"..."` whose opening quote is at `q`, starting the record at `start`. */
function scanQuotedFrom(ctx, start, q, end) {
  const t = ctx.text;
  let j = q + 1;
  while (j < end) {
    const ch = t[j];
    if (ch === '\\') j += 2;
    else if (ch === '"') {
      addString(ctx, start, j + 1, q + 1, j);
      return j + 1;
    } else if (ch === '\n') break;
    else j++;
  }
  addString(ctx, start, j, q + 1, j);
  return j;
}

/** Lexes a whole file of a C-like language. */
function lexCLike(ctx, info) {
  scanCLike(ctx, 0, ctx.text.length, info, false);
}

// ---------------------------------------------------------------------------------------------------------
// Hash lexer
// ---------------------------------------------------------------------------------------------------------

const PY_STRING_PREFIX = /[rRbBuUfF]{1,2}(?=["'])/y;

/**
 * Scans one string of a hash language starting at its quote `q` index; `start` is where the token began (a Python
 * prefix may precede the quote). Returns the index after it and whether it was triple-quoted.
 */
function scanHashString(ctx, start, q, o) {
  const t = ctx.text;
  const n = t.length;
  const ch = t[q];
  if (o.triple && t.startsWith(ch.repeat(3), q)) {
    const closer = ch.repeat(3);
    let j = q + 3;
    while (j < n) {
      if (t[j] === '\\' && ch === '"' && o.escDouble) j += 2;
      else if (t.startsWith(closer, j)) return { end: j + 3, valueStart: q + 3, valueEnd: j, triple: true };
      else j++;
    }
    return { end: n, valueStart: q + 3, valueEnd: n, triple: true };
  }
  const esc = ch === '"' ? o.escDouble : o.escSingle;
  let j = q + 1;
  while (j < n) {
    const c = t[j];
    if (esc && c === esc) j += 2;
    else if (c === ch) return { end: j + 1, valueStart: q + 1, valueEnd: j, triple: false };
    else if (c === '\n' && !o.multiline) return { end: j, valueStart: q + 1, valueEnd: j, triple: false };
    else j++;
  }
  return { end: n, valueStart: q + 1, valueEnd: n, triple: false };
}

/** Whether the previous non-blank character on the line allows a YAML quoted scalar to start here. */
function yamlQuoteAllowed(t, i) {
  let k = i - 1;
  while (k >= 0 && (t[k] === ' ' || t[k] === '\t')) k--;
  return k < 0 || '\n:-[{,?|>'.includes(t[k]);
}

/**
 * Lexes a hash-comment language. A hash starts a comment at the start of a line or after a space or one of
 * `;&|()`, so shell expansions such as the length operator never count. Python gets statement tracking so that
 * the first string of a module, class or def body is recorded as a docstring comment.
 */
function lexHash(ctx, o) {
  const t = ctx.text;
  const n = t.length;
  const py = o.name === 'py';
  let i = 0;
  let lastSig = '';
  let stmtStart = -1;
  let seenStmt = false;
  let prevStmt = null;
  let parenDepth = 0;
  if (t.startsWith('#!')) i = lineEnd(t, 0);
  while (i < n) {
    const c = t[i];
    if (c === '\n') {
      if (py && parenDepth === 0 && stmtStart >= 0) {
        prevStmt = { start: stmtStart, last: lastSig };
        stmtStart = -1;
        seenStmt = true;
      }
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '\\' && /^\\\r?\n/.test(t.slice(i, i + 3))) {
      i += t[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (o.powershell && c === '<' && t[i + 1] === '#') {
      const close = t.indexOf('#>', i + 2);
      const e = close < 0 ? n : close + 2;
      addComment(ctx, 'block', i, e, splitBody(t.slice(i + 2, close < 0 ? n : close), (l) => l), {});
      i = e;
      continue;
    }
    if (c === '#') {
      const okStart = o.lineStartOnly ? startsLine(ctx, i) : py || i === 0 || /[\s;&|()]/.test(t[i - 1]);
      if (okStart) {
        if (o.cmake && t[i + 1] === '[') {
          const m = /^#\[(=*)\[/.exec(t.slice(i, i + 20));
          if (m) {
            const closer = ']' + m[1] + ']';
            const close = t.indexOf(closer, i + m[0].length);
            const e = close < 0 ? n : close + closer.length;
            addComment(ctx, 'block', i, e, splitBody(t.slice(i + m[0].length, close < 0 ? n : close), (l) => l), {});
            i = e;
            continue;
          }
        }
        let e = lineEnd(t, i);
        const stop = e;
        if (e > i && t[e - 1] === '\r') e--;
        addComment(ctx, 'line', i, e, [t.slice(i, e).replace(/^#+/, '').trim()], {});
        i = stop;
        continue;
      }
    }
    if (py && stmtStart < 0) stmtStart = i;
    let tokStart = i;
    let q = -1;
    if (o.quotes && o.quotes.includes(c)) {
      if (!(o.yaml && !yamlQuoteAllowed(t, i))) q = i;
    } else if (py && /[rRbBuUfF]/.test(c) && (i === 0 || !ID_PART.test(t[i - 1]))) {
      PY_STRING_PREFIX.lastIndex = i;
      const m = PY_STRING_PREFIX.exec(t);
      if (m) q = i + m[0].length;
    }
    if (q < 0 && o.powershell && c === '@' && (t[i + 1] === '"' || t[i + 1] === "'") && /^[ \t]*\r?\n/.test(t.slice(i + 2, i + 40))) {
      const quote = t[i + 1];
      const close = t.indexOf('\n' + quote + '@', i);
      const e = close < 0 ? n : close + 3;
      addString(ctx, i, e, i + 2, close < 0 ? n : close + 1);
      i = e;
      continue;
    }
    if (q >= 0) {
      const s = scanHashString(ctx, tokStart, q, o);
      const isDoc =
        py && stmtStart === tokStart && ((!seenStmt && prevStmt === null) || (prevStmt !== null && prevStmt.last === ':' && /^(?:async\s+def|def|class)\b/.test(t.slice(prevStmt.start, prevStmt.start + 12))));
      if (isDoc) {
        const lines = splitBody(t.slice(s.valueStart, s.valueEnd), (l) => l);
        addComment(ctx, 'docstring', tokStart, s.end, lines, {});
        ctx.docstrings.push({ start: tokStart, end: s.end });
      } else {
        addString(ctx, tokStart, s.end, s.valueStart, s.valueEnd);
      }
      lastSig = t[q];
      i = s.end;
      continue;
    }
    if (py) {
      if (c === '(' || c === '[' || c === '{') parenDepth++;
      else if (c === ')' || c === ']' || c === '}') parenDepth = Math.max(0, parenDepth - 1);
    }
    lastSig = c;
    i++;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Markup and batch lexers
// ---------------------------------------------------------------------------------------------------------

/** Lexes a markup file: angle-bracket comments, and the code inside script and style elements of web files. */
function lexMarkup(ctx, o) {
  const t = ctx.text;
  const n = t.length;
  const lower = t.toLowerCase();
  let i = 0;
  while (i < n) {
    const j = t.indexOf('<', i);
    if (j < 0) break;
    if (t.startsWith('<!--', j)) {
      const close = t.indexOf('-->', j + 4);
      const e = close < 0 ? n : close + 3;
      addComment(ctx, 'markup', j, e, splitBody(t.slice(j + 4, close < 0 ? n : close), (l) => l), {});
      i = e;
      continue;
    }
    if (t.startsWith('<![CDATA[', j)) {
      const close = t.indexOf(']]>', j);
      i = close < 0 ? n : close + 3;
      continue;
    }
    if (o.embedded) {
      const m = /^<(script|style)\b([^>]*)>/i.exec(t.slice(j, j + 400));
      if (m) {
        const tag = m[1].toLowerCase();
        const bodyStart = j + m[0].length;
        const closeIdx = lower.indexOf('</' + tag, bodyStart);
        const bodyEnd = closeIdx < 0 ? n : closeIdx;
        const type = /type\s*=\s*["']?([^"'\s>]+)/i.exec(m[2]);
        if (tag === 'style') {
          const lang = /lang\s*=\s*["']?(scss|less)/i.exec(m[2]);
          scanCLike(ctx, bodyStart, bodyEnd, lang ? BY_EXT.get('.scss') : BY_EXT.get('.css'), false);
        } else if (!type || /javascript|module|ecmascript|typescript/i.test(type[1])) {
          scanCLike(ctx, bodyStart, bodyEnd, BY_EXT.get('.js'), false);
        }
        i = bodyEnd;
        continue;
      }
    }
    i = j + 1;
  }
}

/** Lexes a batch file: lines that begin with REM (optionally after an at sign) or a double colon. */
function lexBatch(ctx) {
  const t = ctx.text;
  let pos = 0;
  while (pos <= t.length) {
    const e = lineEnd(t, pos);
    const line = t.slice(pos, e).replace(/\r$/, '');
    const m = /^([ \t]*)@?(?:REM(?=\s|$)|::)(.*)$/i.exec(line);
    if (m) addComment(ctx, 'line', pos + m[1].length, pos + line.length, [m[2].trim()], {});
    if (e >= t.length) break;
    pos = e + 1;
  }
}

/** Runs the lexer of the file's family and returns the context with its comments sorted by position. */
function lex(text, info) {
  const ctx = makeContext(text);
  if (info.family === 'clike') lexCLike(ctx, info);
  else if (info.family === 'hash') lexHash(ctx, info);
  else if (info.family === 'markup') lexMarkup(ctx, info);
  else lexBatch(ctx);
  ctx.comments.sort((a, b) => a.start - b.start);
  return ctx;
}

/** The text with comments and string contents replaced by spaces, keeping line breaks and offsets. */
function maskedText(ctx) {
  const arr = ctx.text.split('');
  for (const [s, e] of ctx.blanks) {
    for (let k = s; k < e && k < arr.length; k++) if (arr[k] !== '\n' && arr[k] !== '\r') arr[k] = ' ';
  }
  return arr.join('');
}

// ---------------------------------------------------------------------------------------------------------
// Comment rules
// ---------------------------------------------------------------------------------------------------------

const HASH_REF = /(?<![\w&])#(\d{1,5})(?!\w)/g;
const WORD_REFS = [/\bissues?\s+#?\d{1,5}\b/i, /\bPRs?\s*#?\d{1,5}\b/, /\bpull\s+requests?\s*#?\d{1,5}\b/i, /\/(?:issues|pull)\/\d+/];
const DATE_RE = /(?<![\d-])20\d\d-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?(?!\d)(?!-\d)/;
const HISTORY_RES = [
  /\bformerly\b/i,
  /\boriginally\b/i,
  /\bpre-#/i,
  /\bbefore #/i,
  /\bsince #/i,
  /\bpost-#/i,
  /\bthe old (?:code|version)\b/i,
  /\bregression of\b/i,
];
const PREVIOUSLY_STATE = new Set(['any', 'a', 'an', 'the', 'each', 'every', 'all', 'no', 'is', 'are', 'be', 'been', 'being', 'if', 'whether', 'already', 'once', 'of']);
const FIXED_IN_SKIP = /^(?:advance|place|size|width|height|length|position|order|scope|number|count|memory|time)$/i;
const EVENT_CONTEXT = /\b(?:whose|nothing|nobody|while|when|whenever|if|once|unless|where)\b[^.;:]*$/i;
const USED_TO_SKIP = new Set([
  'is', 'are', 'be', 'been', 'being', 'get', 'gets', 'getting', 'also', 'only', 'then', 'can', 'could', 'will', 'would', 'may',
  'might', 'must', 'should', 'commonly', 'typically', 'usually', 'often', 'just', 'simply', 'mainly', 'mostly', 'primarily',
  'widely', 'not', 'never', 'always',
]);
const TODO_RES = [/\b(?:TODO|FIXME|XXX)\b/, /\b(?:todo|fixme)(?=:)/i];
// Function words per language. Words that are also common in English comments or code (as, do, is, die, el, es,
// per, non, van, op, em, lo, sin, con, del, da) are left out, and two distinct words of ONE language are needed.
const FOREIGN_WORDS = [
  'le la les des du une est sont pour avec dans sur qui que pas ne ce cette au aux mais ou donc être avoir fait quand',
  'los las una por para que está están pero como cuando también este esta muy sobre',
  'der das und ist nicht mit für auf dem den ein eine sich wird auch oder wenn werden',
  'il gli della delle che è sono una questo questa quando anche',
  'os uma não com para que é são mas quando também este esta',
  'het een en niet met voor dat zijn wordt ook maar wanneer',
].map((list) => new Set(list.split(' ')));
// English function words that no language of FOREIGN_WORDS writes the same way (so « a », « in », « on », « is »,
// « as » are left out: they also occur in French, Spanish, Italian, German or Dutch text).
const ENGLISH_WORDS = new Set(
  'the an of to and are for with that this it be by from not which like when if into than these those their'.split(' ')
);
const ACCENTED_RE = /[À-ÖØ-öø-ÿĀ-ſ]/g;
const NON_LATIN_WORD_RE = /[\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Greek}]{2,}/u;
const COLOUR_LANGS = new Set(['css', 'scss', 'markup']);

/** Whether the text cites an issue or pull request; a bare three- or six-digit hash token counts as a colour in style files. */
function hasIssueRef(raw, colourLang) {
  const text = unquoted(raw);
  for (const m of text.matchAll(HASH_REF)) {
    if (colourLang && (m[1].length === 3 || m[1].length === 6)) continue;
    return true;
  }
  return WORD_REFS.some((re) => re.test(text));
}

/**
 * Whether the text tells the code's past. Besides the fixed phrases:
 *  - the two words "used" and "to" in a row are a breach when "be" follows, or when the word before them is not one
 *    that makes it a present-tense purpose; a comma or an opening parenthesis right before them is a purpose too,
 *    and so is a capital "Used" that opens a sentence (« Reads the file. Used to choose... »);
 *  - a change verb after "was" (changed, removed, moved and so on) describes an event of the running program when a subordinating word such as
 *    "when" or "whose" comes earlier in the line, or when "and" or "or" follows; those are not code history;
 *  - the adverb meaning "at an earlier time", right after a word such as "any" or "the", describes the state of data;
 *  - the word "fixed" then "in" in a row, followed by a measure word such as "advance" or "size", is not a release reference.
 */
function hasHistory(text) {
  if (HISTORY_RES.some((re) => re.test(text))) return true;
  for (const m of text.matchAll(/\bused to(?:\s+(\w+))?/gi)) {
    if (m[1] && m[1].toLowerCase() === 'be') return true;
    const head = text.slice(0, m.index);
    if (/[,(]\s*$/.test(head)) continue;
    const before = /(\w+)\W*$/.exec(head);
    if (!before || /[.!?;:]\s*$/.test(head)) {
      if (m[0][0] === 'U') continue;
      return true;
    }
    if (!USED_TO_SKIP.has(before[1].toLowerCase())) return true;
  }
  for (const m of text.matchAll(/\bpreviously\b/gi)) {
    const before = /(\w+)\W*$/.exec(text.slice(0, m.index));
    if (!before || !PREVIOUSLY_STATE.has(before[1].toLowerCase())) return true;
  }
  for (const m of text.matchAll(/\bfixed in\b(?:\s+(\w+))?/gi)) {
    if (!m[1] || !FIXED_IN_SKIP.test(m[1])) return true;
  }
  for (const m of text.matchAll(/\bwas (?:changed|replaced|removed|renamed|moved|added)\b(?:\s+(\w+))?/gi)) {
    const next = (m[1] || '').toLowerCase();
    if (next === 'and' || next === 'or') continue;
    if (!EVENT_CONTEXT.test(text.slice(0, m.index))) return true;
  }
  return false;
}

/** The rule ids a single comment line breaks, among the ticket, date, history and deferred-work rules. */
function lineRules(text, colourLang) {
  const hits = [];
  if (hasIssueRef(text, colourLang)) hits.push('issue-ref');
  if (DATE_RE.test(text)) hits.push('date');
  if (hasHistory(text)) hits.push('history');
  if (TODO_RES.some((re) => re.test(text))) hits.push('todo');
  return hits;
}

/**
 * The text without its quoted parts: an English comment may quote a message in another language or an example reference.
 * Typographic quotes and guillemets are always removed; straight double quotes only when the line holds an even
 * number of them, since an odd count means a quotation that continues on another line and pairing would swap
 * quoted and unquoted text.
 */
function unquoted(text) {
  let out = text.replace(/“[^”]*”|«[^»]*»/g, ' ');
  if ((out.match(/"/g) || []).length % 2 === 0) out = out.replace(/"[^"]*"/g, ' ');
  return out;
}

/**
 * Whether a whole comment is written in a language other than English, judged outside quotes.
 *  - Two distinct function words of the same other language are enough on their own.
 *  - Two accented Latin letters, or a word of two letters or more in a non-Latin script, count only when the
 *    comment holds no English function word: an English sentence may cite « É, Ø » or « 中文 » as examples.
 *    One accent (« Café ») or one Greek letter (« Δt ») never counts.
 */
function looksNonEnglish(raw) {
  const text = unquoted(raw);
  const words = new Set(text.toLowerCase().match(/\p{L}+/gu) || []);
  if (FOREIGN_WORDS.some((set) => [...words].filter((w) => set.has(w)).length >= 2)) return true;
  if ([...words].some((w) => ENGLISH_WORDS.has(w))) return false;
  return NON_LATIN_WORD_RE.test(text) || (text.match(ACCENTED_RE) || []).length >= 2;
}

/** Whether a single line holds one sign of another language; picks the line a non-English group is reported on. */
function hasNonEnglishSignal(raw) {
  const text = unquoted(raw);
  if (NON_LATIN_WORD_RE.test(text) || (text.match(ACCENTED_RE) || []).length > 0) return true;
  return (text.toLowerCase().match(/\p{L}+/gu) || []).some((w) => FOREIGN_WORDS.some((set) => set.has(w)));
}

/** Shortens text to the excerpt limit. */
function clip(s) {
  const x = s.trim().replace(/\s+/g, ' ');
  return x.length > EXCERPT_MAX ? x.slice(0, EXCERPT_MAX - 3) + '...' : x;
}

/**
 * Groups comments so a sentence split over several lines is judged as one text: block, markup and docstring
 * comments are one group each; consecutive full-line line comments on adjacent lines form one group.
 */
function commentGroups(ctx) {
  const groups = [];
  for (const c of ctx.comments) {
    const last = groups[groups.length - 1];
    if (c.kind === 'line' && c.fullLine && last && last.joinable && last.endLine === c.line - 1) {
      last.lines.push(...c.lines);
      last.endLine = c.line;
    } else {
      groups.push({ lines: [...c.lines], endLine: c.endLine, joinable: c.kind === 'line' && c.fullLine });
    }
  }
  return groups;
}

/** Applies the comment rules to every comment line and every comment group. */
function commentViolations(ctx, info, out) {
  const colour = COLOUR_LANGS.has(info.name);
  for (const g of commentGroups(ctx)) {
    for (const l of g.lines) {
      if (!l.text) continue;
      for (const rule of lineRules(l.text, colour)) out.push({ line: l.line, rule, excerpt: clip(l.text) });
    }
    const joined = g.lines.map((l) => l.text).join(' ');
    if (joined && looksNonEnglish(joined)) {
      const first = g.lines.find((l) => hasNonEnglishSignal(l.text)) || g.lines.find((l) => l.text) || g.lines[0];
      out.push({ line: first.line, rule: 'non-english', excerpt: clip(first.text) });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Test names
// ---------------------------------------------------------------------------------------------------------

const ISSUE_NAME = /issue_?\d+/i;

/** The rule ids a test title breaks: test-name for a ticket reference, plus date and history. */
function titleRules(title) {
  const hits = [];
  if (hasIssueRef(title, false) || ISSUE_NAME.test(title)) hits.push('test-name');
  if (DATE_RE.test(title)) hits.push('date');
  if (hasHistory(title)) hits.push('history');
  return hits;
}

/** Reports the rules a title breaks, at the line of `offset`. */
function reportTitle(ctx, offset, title, out) {
  for (const rule of titleRules(title)) out.push({ line: lineOf(ctx, offset), rule, excerpt: clip(title) });
}

/** Finds JS and TS test titles: the first string argument of describe, it, test, suite and context. */
function jsTestNames(ctx, M, out) {
  const re = /(?<![.\w$])(?:describe|it|test|suite|context)(?:\s*\.\s*(?:only|skip|todo|concurrent|serial|fixme))?\s*\(\s*(?=['"`])/g;
  for (const m of M.matchAll(re)) {
    const rec = ctx.stringAt.get(m.index + m[0].length);
    if (rec) reportTitle(ctx, rec.start, rec.value, out);
  }
}

/** Finds Go test function names and the first string of t.Run. */
function goTestNames(ctx, M, out) {
  for (const m of M.matchAll(/^func[ \t]+((?:Test|Benchmark|Fuzz|Example)\w*)[ \t]*\(/gm)) {
    if (ISSUE_NAME.test(m[1])) out.push({ line: lineOf(ctx, m.index), rule: 'test-name', excerpt: clip(m[1]) });
  }
  for (const m of M.matchAll(/\b[tb]\.Run\s*\(\s*(?=["`])/g)) {
    const rec = ctx.stringAt.get(m.index + m[0].length);
    if (rec) reportTitle(ctx, rec.start, rec.value, out);
  }
}

/** Finds Python test function names. */
function pyTestNames(ctx, M, out) {
  for (const m of M.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)[ \t]*\(/gm)) {
    if (ISSUE_NAME.test(m[1])) out.push({ line: lineOf(ctx, m.index), rule: 'test-name', excerpt: clip(m[1]) });
  }
}

const CS_TEST_ATTR = /\[\s*(?:Fact|Theory|Test|TestMethod|TestCase)\b[^\]]*\]/g;
const CS_METHOD_AFTER_ATTR = /(?:\s*\[[^\]]*\])*\s*(?:(?:public|private|protected|internal|static|async|virtual|override|unsafe|sealed|new)\s+)*[\w<>[\],.?]+(?:\s*<[^>]*>)?\s+(\w+)\s*(?:<[^>]*>)?\s*\(/y;

/** Finds C# methods carrying a test attribute and returns their name offsets; reports names that cite a ticket. */
function csTestNames(ctx, M, out) {
  const names = new Set();
  for (const m of M.matchAll(CS_TEST_ATTR)) {
    CS_METHOD_AFTER_ATTR.lastIndex = m.index + m[0].length;
    const k = CS_METHOD_AFTER_ATTR.exec(M);
    if (!k) continue;
    const nameOffset = k.index + k[0].lastIndexOf(k[1]);
    names.add(nameOffset);
    if (ISSUE_NAME.test(k[1])) out.push({ line: lineOf(ctx, nameOffset), rule: 'test-name', excerpt: clip(k[1]) });
  }
  return names;
}

/** Finds Google Test macros: TEST, TEST_F, TEST_P and TYPED_TEST with their suite and case names. */
function cppTestNames(ctx, M, out) {
  for (const m of M.matchAll(/\b(?:TEST|TEST_F|TEST_P|TYPED_TEST)\s*\(\s*(\w+)\s*,\s*(\w+)/g)) {
    if (ISSUE_NAME.test(m[1]) || ISSUE_NAME.test(m[2])) out.push({ line: lineOf(ctx, m.index), rule: 'test-name', excerpt: clip(m[1] + ', ' + m[2]) });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Missing docstrings
// ---------------------------------------------------------------------------------------------------------

const BRANCH_RE = /\b(?:if|for|foreach|while|switch|case|try|catch)\b/;
const GO_BRANCH_RE = /\b(?:if|for|switch|case|select)\b/;
const PY_BRANCH_RE = /\b(?:if|elif|for|while|try|except|match|case)\b/;
const NOT_METHODS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'new', 'typeof', 'await', 'with', 'else', 'do', 'super']);

/** Index of paired brackets of the masked text and the brace depth before each character. */
function bracketIndex(M) {
  const n = M.length;
  const brace = new Int32Array(n).fill(-1);
  const paren = new Int32Array(n).fill(-1);
  const square = new Int32Array(n).fill(-1);
  const depth = new Int32Array(n + 1);
  const stacks = { '{': [], '(': [], '[': [] };
  const tables = { '{': brace, '(': paren, '[': square };
  const closers = { '}': '{', ')': '(', ']': '[' };
  let d = 0;
  for (let i = 0; i < n; i++) {
    depth[i] = d;
    const c = M[i];
    if (c === '{' || c === '(' || c === '[') {
      stacks[c].push(i);
      if (c === '{') d++;
    } else if (c === '}' || c === ')' || c === ']') {
      const open = closers[c];
      if (stacks[open].length) {
        const o = stacks[open].pop();
        tables[open][o] = i;
        tables[open][i] = o;
      }
      if (c === '}' && d > 0) d--;
    }
  }
  depth[n] = d;
  return { brace, paren, square, depth };
}

/** The previous non-blank character index before `i`, or -1. */
function prevSig(M, i) {
  let q = i - 1;
  while (q >= 0 && /\s/.test(M[q])) q--;
  return q;
}

/**
 * Finds the body that follows a parameter list: the first open brace before any semicolon or arrow.
 * Returns {start, end} offsets of the braces, or null for a declaration without a body.
 */
function bodyAfterParams(M, j, bi) {
  const limit = Math.min(M.length, j + 400);
  while (j < limit) {
    const c = M[j];
    if (c === '{') {
      const e = bi.brace[j];
      return e < 0 ? null : { start: j, end: e };
    }
    if (c === ';' || (c === '=' && M[j + 1] === '>')) return null;
    j++;
  }
  return null;
}

/** End offset of an expression-bodied arrow function that starts at `k`: a semicolon, a closer, or a line that stops continuing. */
function expressionEnd(M, k, bi) {
  const n = M.length;
  let i = k;
  while (i < n) {
    const c = M[i];
    if (c === '(' && bi.paren[i] > 0) i = bi.paren[i] + 1;
    else if (c === '{' && bi.brace[i] > 0) i = bi.brace[i] + 1;
    else if (c === '[' && bi.square[i] > 0) i = bi.square[i] + 1;
    else if (c === ';' || c === ',' || c === ')' || c === ']' || c === '}') return i;
    else if (c === '\n') {
      const before = M[prevSig(M, i)] || '';
      let nx = i + 1;
      while (nx < n && /\s/.test(M[nx])) nx++;
      if ('=>(,+-*/?:&|.'.includes(before) || '.?:&|+-*/'.includes(M[nx] || '')) i++;
      else return i;
    } else i++;
  }
  return n;
}

/** The body of an arrow function whose `=>` ends just before `k`. */
function arrowBody(M, k, bi) {
  while (k < M.length && /\s/.test(M[k])) k++;
  if (M[k] === '{') {
    const e = bi.brace[k];
    return e < 0 ? null : { start: k, end: e };
  }
  return { start: k - 1, end: expressionEnd(M, k, bi) };
}

/** The body of the function or arrow function written at `j` (after an equals sign or a colon), or null. */
function functionValueBody(M, j, bi) {
  const rest = M.slice(j, j + 12);
  const asyncM = /^async\b\s*/.exec(rest);
  if (asyncM) j += asyncM[0].length;
  if (/^function\b/.test(M.slice(j, j + 9))) {
    const open = M.indexOf('(', j);
    const close = open < 0 ? -1 : bi.paren[open];
    return close < 0 ? null : bodyAfterParams(M, close + 1, bi);
  }
  if (M[j] === '(') {
    const close = bi.paren[j];
    if (close < 0) return null;
    let k = close + 1;
    while (k < M.length && /\s/.test(M[k])) k++;
    if (M[k] === ':') {
      const idx = M.indexOf('=>', k);
      if (idx < 0 || idx - k > 300 || M.slice(k, idx).includes(';')) return null;
      k = idx;
    }
    return M.startsWith('=>', k) ? arrowBody(M, k + 2, bi) : null;
  }
  const single = /^[\w$]+[ \t]*=>/.exec(M.slice(j, j + 80));
  return single ? arrowBody(M, j + single[0].length, bi) : null;
}

/** Walks back over `async`, `export` and `default` from a function keyword; returns the declaration head offset or -1. */
function declarationHead(M, start) {
  let p = start;
  for (;;) {
    const q = prevSig(M, p);
    if (q < 0) return p;
    const w = /(?:^|[^\w$])(async|export|default)$/.exec(M.slice(Math.max(0, q - 8), q + 1));
    if (w) {
      p = q + 1 - w[1].length;
      continue;
    }
    return ';{})'.includes(M[q]) ? p : -1;
  }
}

/** Finds the functions of a JS or TS file: declarations, class members, module-level function values and object methods. */
function findJsFunctions(M, bi) {
  const fns = [];
  const push = (name, head, body) => {
    if (body) fns.push({ name, head, bodyText: M.slice(body.start + 1, body.end), bodyStart: body.start });
  };
  for (const m of M.matchAll(/(?<![\w$.])function\b\s*\*?\s*([\w$]*)\s*(?:<[^<>()]*>)?\s*\(/g)) {
    if (!m[1]) continue;
    const head = declarationHead(M, m.index);
    const open = m.index + m[0].length - 1;
    const close = bi.paren[open];
    if (head < 0 || close < 0) continue;
    push(m[1], head, bodyAfterParams(M, close + 1, bi));
  }
  const moduleRe = /^[ \t]*(?:export[ \t]+(?:default[ \t]+)?)?(?:(?:const|let|var)[ \t]+([\w$]+)|((?:module\.)?exports(?:\.[\w$]+)*|[\w$]+(?:\.[\w$]+)+))[ \t]*(?::[^=\n]*)?=(?!=)[ \t]*/gm;
  for (const m of M.matchAll(moduleRe)) {
    if (bi.depth[m.index] !== 0) continue;
    push(m[1] || m[2], m.index + /^[ \t]*/.exec(m[0])[0].length, functionValueBody(M, m.index + m[0].length, bi));
  }
  for (const cm of M.matchAll(/(?<![\w$.])class\b[^{;]*\{/g)) {
    const open = cm.index + cm[0].length - 1;
    const close = bi.brace[open];
    if (close < 0) continue;
    const memberDepth = bi.depth[open] + 1;
    const atMember = (idx) => {
      if (bi.depth[idx] !== memberDepth) return false;
      const q = prevSig(M, idx);
      return q <= open || '{};)]'.includes(M[q]);
    };
    const methodRe = /(?<![\w$])((?:(?:public|private|protected|static|async|override|abstract|readonly|declare|get|set)[ \t]+)*)(\*?[ \t]*)(#?[\w$]+|\[[^\]\n]+\])[ \t]*(?:<[^<>()]*>)?[ \t]*\(/g;
    methodRe.lastIndex = open + 1;
    for (let m = methodRe.exec(M); m && m.index < close; m = methodRe.exec(M)) {
      if (!atMember(m.index) || NOT_METHODS.has(m[3])) continue;
      const paren = m.index + m[0].length - 1;
      const pc = bi.paren[paren];
      if (pc < 0) continue;
      push(m[3], m.index, bodyAfterParams(M, pc + 1, bi));
    }
    const fieldRe = /(?<![\w$])((?:(?:public|private|protected|static|readonly)[ \t]+)*)(#?[\w$]+)[ \t]*(?::[^=;\n]+)?=(?!=)[ \t]*/g;
    fieldRe.lastIndex = open + 1;
    for (let m = fieldRe.exec(M); m && m.index < close; m = fieldRe.exec(M)) {
      if (!atMember(m.index)) continue;
      push(m[2], m.index, functionValueBody(M, m.index + m[0].length, bi));
    }
  }
  for (let i = 0; i < M.length; i++) {
    if (M[i] !== '{' || bi.depth[i] !== 0 || bi.brace[i] < 0) continue;
    const q = prevSig(M, i);
    const word = /(\w+)$/.exec(M.slice(Math.max(0, q - 8), q + 1));
    const isObject = (q >= 0 && '=(,:[?'.includes(M[q])) || (word && (word[1] === 'return' || word[1] === 'default'));
    if (!isObject) continue;
    const close = bi.brace[i];
    const memberRe = /(?<![\w$])(?:(?:async|get|set)[ \t]+)?(\*?[ \t]*)([\w$]+|\[[^\]\n]+\])[ \t]*(?:\(|:[ \t]*(?=(?:async\b[ \t]*)?(?:function\b|\(|[\w$]+[ \t]*=>)))/g;
    memberRe.lastIndex = i + 1;
    for (let m = memberRe.exec(M); m && m.index < close; m = memberRe.exec(M)) {
      if (bi.depth[m.index] !== 1) continue;
      const pq = prevSig(M, m.index);
      if (pq < 0 || !'{,'.includes(M[pq])) continue;
      const end = m.index + m[0].length;
      if (M[end - 1] === '(') {
        const pc = bi.paren[end - 1];
        if (pc >= 0 && !NOT_METHODS.has(m[2])) push(m[2], m.index, bodyAfterParams(M, pc + 1, bi));
      } else push(m[2], m.index, functionValueBody(M, end, bi));
    }
  }
  const seen = new Set();
  return fns.filter((f) => !seen.has(f.bodyStart) && seen.add(f.bodyStart));
}

/** Parenthesis ranges of calls to test blocks and hooks; functions inside them are test code. */
function jsTestRanges(M, bi) {
  const ranges = [];
  const re = /(?<![.\w$])(?:describe|it|test|suite|context|beforeEach|afterEach|beforeAll|afterAll|before|after)(?:\s*\.\s*\w+)?\s*\(/g;
  for (const m of M.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    if (bi.paren[open] > 0) ranges.push([open, bi.paren[open]]);
  }
  return ranges;
}

/** Finds Go functions and methods with a body. */
function findGoFunctions(M, bi) {
  const fns = [];
  for (const m of M.matchAll(/^func[ \t]+(?:\([^)]*\)[ \t]*)?(\w+)[ \t]*(?:\[[^\]]*\])?[ \t]*\(/gm)) {
    const open = m.index + m[0].length - 1;
    let j = bi.paren[open] + 1;
    if (j <= 0) continue;
    let body = null;
    const limit = Math.min(M.length, j + 600);
    while (j < limit) {
      const c = M[j];
      if (c === '{') {
        if (/(?:interface|struct)\s*$/.test(M.slice(Math.max(0, j - 12), j))) {
          const skip = bi.brace[j];
          if (skip < 0) break;
          j = skip + 1;
          continue;
        }
        body = bi.brace[j] < 0 ? null : { start: j, end: bi.brace[j] };
        break;
      }
      if (c === '\n' && /^func\b/.test(M.slice(j + 1, j + 6))) break;
      j++;
    }
    if (body) fns.push({ name: m[1], head: m.index, bodyText: M.slice(body.start + 1, body.end), bodyStart: body.start, exempt: /^(?:Test|Benchmark|Fuzz|Example)/.test(m[1]) });
  }
  return fns;
}

/** Finds Python functions; the body is every following line indented deeper than the def. */
function findPyFunctions(ctx, M, bi) {
  const fns = [];
  for (const m of M.matchAll(/^([ \t]*)(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*\(/gm)) {
    const open = m.index + m[0].length - 1;
    const close = bi.paren[open];
    if (close < 0) continue;
    let colon = -1;
    let d = 0;
    for (let j = close + 1; j < Math.min(M.length, close + 300); j++) {
      const c = M[j];
      if (c === '(' || c === '[' || c === '{') d++;
      else if (c === ')' || c === ']' || c === '}') d--;
      else if (c === ':' && d === 0) {
        colon = j;
        break;
      }
    }
    if (colon < 0) continue;
    const indent = m[1].replace(/\t/g, '    ').length;
    const eol = lineEnd(M, colon);
    const rest = M.slice(colon + 1, eol);
    let bodyText = rest;
    if (!rest.trim()) {
      const lines = [];
      let pos = eol + 1;
      while (pos <= M.length) {
        const e = lineEnd(M, pos);
        const line = M.slice(pos, e);
        if (line.trim()) {
          const ind = /^[ \t]*/.exec(line)[0].replace(/\t/g, '    ').length;
          if (ind <= indent) break;
        }
        lines.push(line);
        if (e >= M.length) break;
        pos = e + 1;
      }
      bodyText = lines.join('\n');
    }
    const documented = ctx.docstrings.some((d2) => d2.start > colon && /^\s*$/.test(M.slice(colon + 1, d2.start)));
    fns.push({ name: m[2], head: m.index + m[1].length, bodyText, bodyStart: colon, exempt: /^test/.test(m[2]), documented });
  }
  return fns;
}

const CS_MODIFIERS = 'public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial|readonly';
const CS_NOT_METHODS = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'return', 'new', 'throw', 'fixed', 'sizeof', 'typeof', 'nameof', 'when', 'await', 'checked', 'unchecked', 'else', 'yield', 'base', 'this']);

/** Finds C# methods and constructors that have a block or expression body. */
function findCsFunctions(ctx, M, bi) {
  const fns = [];
  const re = new RegExp(
    '^[ \\t]*((?:\\[[^\\]\\n]*\\][ \\t]*)*)((?:(?:' + CS_MODIFIERS + ')[ \\t]+)*)(?:([\\w.]+(?:<[^()=;{}\\n]*>)?(?:\\[[, ]*\\])*\\??)[ \\t]+)?(\\w+)[ \\t]*(?:<[^()=;{}\\n]*>)?[ \\t]*\\(',
    'gm'
  );
  for (const m of M.matchAll(re)) {
    const name = m[4];
    if (CS_NOT_METHODS.has(name) || (m[3] && CS_NOT_METHODS.has(m[3]) && m[3] !== 'new')) continue;
    if (!m[3] && !/\b(?:public|private|protected|internal|static)\b/.test(m[2])) continue;
    const open = m.index + m[0].length - 1;
    let j = bi.paren[open] + 1;
    if (j <= 0) continue;
    let body = null;
    const limit = Math.min(M.length, j + 400);
    for (; j < limit; j++) {
      const c = M[j];
      if (c === '(' && bi.paren[j] > 0) j = bi.paren[j];
      else if (c === '{') {
        body = bi.brace[j] < 0 ? null : { start: j, end: bi.brace[j] };
        break;
      } else if (c === '=' && M[j + 1] === '>') {
        const e = M.indexOf(';', j);
        body = e < 0 ? null : { start: j + 1, end: e };
        break;
      } else if (c === ';') break;
    }
    if (!body) continue;
    const head = m.index + /^[ \t]*/.exec(m[0])[0].length;
    fns.push({ name, head, bodyText: M.slice(body.start + 1, body.end), bodyStart: body.start, attrText: m[1] });
  }
  return fns;
}

const CPP_NOT_FUNCTIONS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'else', 'do', 'defined', 'alignof', 'static_assert', 'decltype', 'typeof', 'throw', 'new', 'delete']);
const CPP_ATTRIBUTE_CALL = /\b(?:alignas|_Alignas|__declspec|__attribute__)\s*\(\)/g;
const CPP_ACCESS_LABEL = /^\s*(?:(?:public|private|protected)(?:\s+(?:Q_)?slots)?|signals|Q_SIGNALS|Q_SLOTS)\s*$/;
const CPP_SKIP_LINE = /^(?:template\s*<.*>|\[\[[^\]]*\]\]|[A-Z_][A-Z0-9_]*(?:\s*\(.*\))?)$/;
const CPP_QUALIFIERS = /^((?:\s|const\b|volatile\b|noexcept\b|override\b|final\b|mutable\b|throw\b|&&?|\(\)|[A-Z_][A-Z0-9_]*\b)*)(?:->(?:[^:;]|::)*)?(?::(?!:).*)?$/s;

/** Blanks every preprocessor directive, continuation lines included, so macro bodies never unbalance the braces. */
function blankPreprocessor(M) {
  return M.replace(/^[ \t]*#(?:[^\n]*\\\r?\n)*[^\n]*/gm, (s) => s.replace(/[^\n\r]/g, ' '));
}

/** Index of the `>` closing the angle bracket opened at `i` in `s`, stepping over parentheses, or -1 when it is a comparison. */
function skipAngle(s, i) {
  let depth = 0;
  let paren = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === '(') paren++;
    else if (c === ')') paren--;
    else if (paren === 0 && (c === ';' || c === '{' || c === '}' || c === '=')) return -1;
    else if (paren === 0 && c === '<') depth++;
    else if (paren === 0 && c === '>' && s[j - 1] !== '-' && --depth === 0) return j;
  }
  return -1;
}

/** Top-level parenthesis groups of the declaration head M[from, to) as [open, close] pairs, skipping template argument lists. */
function cppParenGroups(M, bi, from, to) {
  const groups = [];
  let i = from;
  while (i < to) {
    if (M[i] === '(' && bi.paren[i] > i) {
      groups.push([i, bi.paren[i]]);
      i = bi.paren[i] + 1;
    } else if (M[i] === '<' && /\w/.test(M[i - 1] || '')) {
      const close = skipAngle(M.slice(i, to), 0);
      i = close < 0 ? i + 1 : i + close + 1;
    } else i++;
  }
  return groups;
}

/** The head text with every top-level parenthesis group collapsed to `()` and every leading template parameter list removed. */
function cppFlatHead(M, bi, from, to) {
  let out = '';
  let last = from;
  for (const [o, c] of cppParenGroups(M, bi, from, to)) {
    out += M.slice(last, o) + '()';
    last = c + 1;
  }
  out += M.slice(last, to);
  const t = /^\s*template\s*</.exec(out);
  if (t) {
    const close = skipAngle(out, t[0].length - 1);
    if (close >= 0) out = out.slice(close + 1);
  }
  return out.replace(CPP_ATTRIBUTE_CALL, '');
}

/** Whether a flattened declaration head assigns something with a top-level equals sign, as a variable initializer does. */
function cppAssigns(flat) {
  return flat.replace(/\boperator\s*(?:\(\)|[^\w\s(]+)/g, 'operator').replace(/[=!<>]=/g, '').includes('=');
}

/**
 * Decides whether the declaration M[stmt, open) followed by a brace is a function definition that this tool pairs
 * with a doc comment: a free function or a member defined in its class. Returns the name, or null for a variable
 * initializer, a macro call, an out-of-class member definition or anything else. `className` is set inside a
 * class body, where a constructor, a destructor and a conversion operator carry no return type.
 */
function cppFunctionName(M, bi, stmt, open, className) {
  const flat = cppFlatHead(M, bi, stmt, open);
  if (!flat.includes('()') || cppAssigns(flat)) return null;
  for (const [o, c] of cppParenGroups(M, bi, stmt, open)) {
    const before = M.slice(stmt, o);
    if (/\boperator\s*$/.test(before) && M.slice(o + 1, c).trim() === '') continue;
    const rest = M.slice(c + 1, open).replace(/\[\[[^\]]*\]\]/g, ' ').replace(/\([^()]*\)/g, '()').replace(/\([^()]*\)/g, '()');
    if (/[;=]/.test(rest.replace(/[=!<>]=/g, '')) || !CPP_QUALIFIERS.test(rest)) continue;
    const op = /\boperator\b(?:\s*[^\w\s(]+|\s*\(\)|\s+[\w:<>*&\s]+?)?\s*$/.exec(before);
    const id = op ? null : /(~?[A-Za-z_]\w*)\s*$/.exec(before);
    if (!op && !id) return null;
    const name = op ? 'operator' : id[1];
    const nameStart = op ? op.index : id.index;
    if (/::\s*$/.test(before.slice(0, nameStart)) || CPP_NOT_FUNCTIONS.has(name)) return null;
    const prefix = cppFlatHead(M, bi, stmt, stmt + nameStart).replace(/\[\[[^\]]*\]\]/g, ' ');
    const typed = /[\w>*&\]]/.test(prefix);
    const memberLike = className !== null && (name === className || name.startsWith('~') || name === 'operator');
    return typed || memberLike ? name : null;
  }
  return null;
}

/** The name of the class, struct or union whose head is `flat`, or '' for an anonymous one; null when `flat` is no such head. */
function cppClassName(flat) {
  if (flat.includes('(') || /\benum\b/.test(flat) || flat.replace(/[=!<>]=/g, '').includes('=')) return null;
  const k = /(?:^|[^\w])(?:class|struct|union)\b([^:]*)/.exec(flat);
  if (!k) return null;
  const names = (k[1].replace(/<.*$/, '').match(/\w+/g) || []).filter((w) => w !== 'final');
  return names.length ? names[names.length - 1] : '';
}

/** The offset where the declaration's own signature starts: leading template, attribute and macro-only lines are skipped. */
function cppSignatureStart(M, stmt, nameLimit) {
  let pos = stmt;
  for (;;) {
    while (pos < nameLimit && /\s/.test(M[pos])) pos++;
    const e = lineEnd(M, pos);
    if (e >= nameLimit || !CPP_SKIP_LINE.test(M.slice(pos, e).trim())) return pos;
    pos = e;
  }
}

/** Collects the function definitions of one namespace, extern block or class body into `fns`, never entering function bodies. */
function walkCppScope(M, bi, from, to, className, fns) {
  let stmt = from;
  for (let i = from; i < to; i++) {
    const c = M[i];
    if (c === ';') stmt = i + 1;
    else if (c === '(' || c === '[') {
      const close = (c === '(' ? bi.paren : bi.square)[i];
      if (close > i) i = close;
    } else if (c === ':' && M[i - 1] !== ':' && M[i + 1] !== ':' && CPP_ACCESS_LABEL.test(M.slice(stmt, i))) stmt = i + 1;
    else if (c === '{') {
      const close = bi.brace[i];
      if (close < i || close >= to) return;
      const flat = cppFlatHead(M, bi, stmt, i);
      let nx = close + 1;
      while (nx < to && /\s/.test(M[nx])) nx++;
      if (/\)[^:;]*(?<!:):(?!:)/.test(flat) && (M[nx] === ',' || M[nx] === '{')) {
        i = close;
        continue;
      }
      const cls = cppClassName(flat);
      if (/\bnamespace\b/.test(flat) && !flat.includes('(') || /^\s*extern\s*"[^"]*"\s*$/.test(flat)) {
        walkCppScope(M, bi, i + 1, close, null, fns);
        stmt = close + 1;
      } else if (cls !== null) walkCppScope(M, bi, i + 1, close, cls, fns);
      else {
        const name = cppFunctionName(M, bi, stmt, i, className);
        if (name !== null) fns.push({ name, head: cppSignatureStart(M, stmt, i), bodyText: M.slice(i + 1, close), bodyStart: i });
        if (!cppAssigns(flat)) stmt = close + 1;
      }
      i = close;
    }
  }
}

/** Finds the C and C++ function definitions that have a body, in namespaces, extern blocks and class bodies. */
function findCppFunctions(M) {
  const P = blankPreprocessor(M);
  const fns = [];
  walkCppScope(P, bracketIndex(P), 0, P.length, null, fns);
  return fns;
}

/** Whether a function body counts as logic: at least four non-blank lines or a branch or loop keyword. */
function hasLogic(bodyText, branchRe) {
  const nonBlank = bodyText.split('\n').filter((l) => l.trim()).length;
  return nonBlank >= 4 || branchRe.test(bodyText);
}

/** Whether a comment that qualifies as documentation ends on the line above the head, after skipping decorator-like lines. */
function hasDocAbove(ctx, headLine, headOffset, accept, skipRe) {
  for (const c of ctx.comments) {
    if (c.endLine === headLine && c.end <= headOffset && accept(c)) return true;
  }
  let line = headLine - 1;
  while (line >= 1 && skipRe && skipRe.test(lineText(ctx, line).trim())) line--;
  return ctx.comments.some((c) => c.endLine === line && c.fullLine && accept(c));
}

/** Reports every function with logic that has no doc comment, for the languages with a function finder. */
function missingDocViolations(ctx, info, M, out) {
  let fns = [];
  let branchRe = BRANCH_RE;
  let accept = () => true;
  let skipRe = null;
  let testNameOffsets = null;
  if (info.name === 'js' || info.name === 'ts') {
    const bi = bracketIndex(M);
    const ranges = jsTestRanges(M, bi);
    fns = findJsFunctions(M, bi).filter((f) => !ranges.some(([s, e]) => f.head > s && f.head < e));
    skipRe = /^(?:@[\w.]+.*|export(?:\s+default)?)$/;
  } else if (info.name === 'go') {
    fns = findGoFunctions(M, bracketIndex(M));
    branchRe = GO_BRANCH_RE;
  } else if (info.name === 'py') {
    fns = findPyFunctions(ctx, M, bracketIndex(M));
    branchRe = PY_BRANCH_RE;
  } else if (info.name === 'cs') {
    const bi = bracketIndex(M);
    fns = findCsFunctions(ctx, M, bi);
    accept = (c) => (c.kind === 'line' && c.isDoc) || (c.kind === 'block' && c.isDoc);
    skipRe = /^\[.*\]$/;
    testNameOffsets = csTestNames(ctx, M, []);
    for (const f of fns) {
      const nameOffset = f.head + M.slice(f.head).indexOf(f.name);
      const above = [];
      for (let l = lineOf(ctx, f.head) - 1; l >= 1 && skipRe.test(lineText(ctx, l).trim()); l--) above.push(lineText(ctx, l));
      f.exempt = testNameOffsets.has(nameOffset) || /\[\s*(?:Fact|Theory|Test|TestMethod|TestCase)\b/.test(f.attrText + above.join(' '));
    }
  } else if (info.name === 'cpp') {
    fns = findCppFunctions(M);
    skipRe = CPP_SKIP_LINE;
  } else return;
  for (const f of fns) {
    if (f.exempt) continue;
    const headLine = lineOf(ctx, f.head);
    const documented = f.documented !== undefined ? f.documented : hasDocAbove(ctx, headLine, f.head, accept, skipRe);
    if (documented || !hasLogic(f.bodyText, branchRe)) continue;
    out.push({ line: headLine, rule: 'missing-doc', excerpt: clip(lineText(ctx, headLine)) });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------------------

/**
 * Finds every breach of the comment rules in a file's text. Lexes the file once, applies the comment rules to
 * the recorded comments, the test-name rules to the masked code, and the missing-doc rule to the functions found
 * there. Returns `{line, rule, excerpt}` records sorted by line.
 */
export function lintText(text, filePath) {
  const info = langOf(filePath);
  if (!info) return [];
  const ctx = lex(text, info);
  const M = maskedText(ctx);
  const out = [];
  commentViolations(ctx, info, out);
  if (info.name === 'js' || info.name === 'ts') jsTestNames(ctx, M, out);
  else if (info.name === 'go') goTestNames(ctx, M, out);
  else if (info.name === 'py') pyTestNames(ctx, M, out);
  else if (info.name === 'cs') csTestNames(ctx, M, out);
  else if (info.name === 'cpp') cppTestNames(ctx, M, out);
  missingDocViolations(ctx, info, M, out);
  const order = (r) => RULES.indexOf(r);
  return out.sort((a, b) => a.line - b.line || order(a.rule) - order(b.rule));
}

/**
 * The violations of `newText` that `oldText` does not already have. Both lists are compared as multisets of
 * rule plus excerpt, so moving an existing faulty comment elsewhere in the file reports nothing, while adding a
 * second copy of it does.
 */
export function newViolations(oldText, newText, filePath) {
  const counts = new Map();
  for (const v of lintText(oldText || '', filePath)) {
    const key = v.rule + '\u0000' + v.excerpt;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const fresh = [];
  for (const v of lintText(newText, filePath)) {
    const key = v.rule + '\u0000' + v.excerpt;
    const left = counts.get(key) || 0;
    if (left > 0) counts.set(key, left - 1);
    else fresh.push(v);
  }
  return fresh;
}

// ---------------------------------------------------------------------------------------------------------
// Repository policy: which files are checked and which rules apply to them
// ---------------------------------------------------------------------------------------------------------

const SKIPPED_SEGMENTS = new Set(['node_modules', 'vendor', 'third_party', 'external', 'extern', 'dist', 'build', 'bin', 'obj', '.next', 'coverage', 'testdata']);
const CONFIG_NAME = '.comment-lint.json';
const ENTRY_KEYS = new Set(['rule', 'paths', 'reason']);

/** Turns a glob into a regular expression that also matches everything below a matched directory. */
function globToRegExp(glob) {
  let re = '';
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '(?:/.*)?$');
}

/** Checks that `list` is a non-empty array of non-empty strings; throws an error naming `where` otherwise. */
function requireStrings(list, where) {
  if (!Array.isArray(list) || list.length === 0 || list.some((s) => typeof s !== 'string' || s === '')) {
    throw new Error(`${where} must be a non-empty list of non-empty strings`);
  }
}

/**
 * Parses and validates the text of a `.comment-lint.json` file. Fails closed: an unknown key, an unknown rule,
 * an empty reason or an empty path list throws an error that names the offending entry.
 * Returns `{exclude: RegExp[], allow: [{rule, paths, reason, patterns}]}`.
 */
export function parseConfig(text) {
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    throw new Error(`${CONFIG_NAME} is not valid JSON: ${e.message}`);
  }
  if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${CONFIG_NAME} must hold an object`);
  for (const k of Object.keys(cfg)) if (k !== 'exclude' && k !== 'allow') throw new Error(`${CONFIG_NAME}: unknown key "${k}"`);
  const exclude = [];
  if (cfg.exclude !== undefined) {
    requireStrings(cfg.exclude, 'exclude');
    for (const g of cfg.exclude) exclude.push(globToRegExp(g));
  }
  const allow = [];
  if (cfg.allow !== undefined) {
    if (!Array.isArray(cfg.allow)) throw new Error('allow must be a list');
    cfg.allow.forEach((entry, i) => {
      const where = `allow[${i}]`;
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${where} must be an object`);
      for (const k of Object.keys(entry)) if (!ENTRY_KEYS.has(k)) throw new Error(`${where}: unknown key "${k}"`);
      if (!RULES.includes(entry.rule)) throw new Error(`${where}: unknown rule ${JSON.stringify(entry.rule)}`);
      requireStrings(entry.paths, `${where}.paths`);
      if (typeof entry.reason !== 'string' || entry.reason.trim() === '') throw new Error(`${where}: reason must be a non-empty string`);
      allow.push({ rule: entry.rule, paths: entry.paths, reason: entry.reason, patterns: entry.paths.map(globToRegExp) });
    });
  }
  return { exclude, allow };
}

/** Loads the configuration of a repository root; an absent file is an empty configuration. Throws on a malformed one. */
export function loadConfig(root) {
  const file = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(file)) return { exclude: [], allow: [] };
  return parseConfig(fs.readFileSync(file, 'utf8'));
}

/**
 * The single answer to "is this file checked, and which rules apply": `rel` is the path relative to the
 * repository root. A file is checked when its extension is scanned, no path segment is a skipped folder, and no
 * exclude glob matches. `allowed` holds the rules switched off for it, `entries` the allow entries that match.
 */
export function policyFor(config, rel) {
  const p = rel.replace(/\\/g, '/');
  const segments = p.split('/');
  const none = { checked: false, allowed: new Set(), entries: [] };
  if (!isScanned(p)) return none;
  if (segments.some((s) => SKIPPED_SEGMENTS.has(s))) return none;
  if (config.exclude.some((re) => re.test(p))) return none;
  const entries = config.allow.filter((a) => a.patterns.some((re) => re.test(p)));
  return { checked: true, allowed: new Set(entries.map((a) => a.rule)), entries };
}

/** The first folder at or above `file` that holds a `.git` file or folder, or null. */
export function findRepoRoot(file) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}
