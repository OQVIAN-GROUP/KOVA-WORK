export type CodeTokenKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'type'
  | 'number'
  | 'func'
  | 'prop';

export type CodeToken = {
  kind: CodeTokenKind;
  text: string;
};

export type CodeLanguageBadge = {
  code: string;
  label: string;
  color: string;
};

const MAX_HIGHLIGHT_CHARS = 32_000;

const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
  'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally', 'throw',
  'new', 'class', 'extends', 'import', 'export', 'from', 'default', 'async',
  'await', 'typeof', 'interface', 'type', 'fn', 'pub', 'mut', 'use', 'mod',
  'struct', 'enum', 'impl', 'trait', 'match', 'where', 'loop', 'in', 'as',
  'ref', 'move', 'unsafe', 'def', 'elif', 'pass', 'with', 'lambda', 'yield',
  'raise', 'and', 'or', 'not', 'is', 'None', 'True', 'False', 'true', 'false',
  'null', 'undefined', 'self', 'this', 'super', 'package', 'func', 'defer',
  'go', 'chan', 'select', 'SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE',
  'DELETE', 'JOIN', 'CREATE', 'TABLE',
]);

const BUILTIN_TYPES = new Set([
  'usize', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'i8', 'i16', 'i32',
  'i64', 'i128', 'f32', 'f64', 'bool', 'str', 'char', 'void', 'number',
  'string', 'boolean', 'any', 'unknown', 'never', 'object', 'dict', 'list',
  'int', 'float', 'bytes',
]);

const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml', 'toml',
]);

export function codeLanguageBadge(lang?: string): CodeLanguageBadge | null {
  const clean = (lang ?? '').trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'py' || clean === 'python') return { code: 'PY', label: 'Python', color: '#3776ab' };
  if (clean === 'rs' || clean === 'rust') return { code: 'RS', label: 'Rust', color: '#dea584' };
  if (clean === 'ts' || clean === 'tsx' || clean === 'typescript') return { code: 'TS', label: 'TypeScript', color: '#3178c6' };
  if (clean === 'js' || clean === 'jsx' || clean === 'javascript' || clean === 'mjs' || clean === 'cjs') {
    return { code: 'JS', label: 'JavaScript', color: '#eab308' };
  }
  if (clean === 'go' || clean === 'golang') return { code: 'GO', label: 'Go', color: '#00add8' };
  if (clean === 'ps1' || clean === 'powershell' || clean === 'pwsh') {
    return { code: 'PS1', label: 'PowerShell', color: '#2563eb' };
  }
  if (clean === 'sh' || clean === 'bash' || clean === 'zsh' || clean === 'shell') {
    return { code: 'SH', label: 'Shell', color: '#4eaa25' };
  }
  if (clean === 'css' || clean === 'scss') return { code: 'CSS', label: 'CSS', color: '#38bdf8' };
  if (clean === 'html' || clean === 'htm' || clean === 'xml') return { code: 'HTML', label: 'HTML', color: '#e34c26' };
  if (clean === 'json') return { code: 'JSON', label: 'JSON', color: '#a1a1aa' };
  if (clean === 'yml' || clean === 'yaml') return { code: 'YML', label: 'YAML', color: '#f43f5e' };
  if (clean === 'sql') return { code: 'SQL', label: 'SQL', color: '#f59e0b' };
  if (clean === 'md' || clean === 'markdown') return { code: 'MD', label: 'Markdown', color: '#94a3b8' };
  if (clean === 'toml') return { code: 'TOML', label: 'TOML', color: '#9c4221' };
  return null;
}

function pushToken(out: CodeToken[], kind: CodeTokenKind, text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (kind === 'plain' && last && last.kind === 'plain') {
    last.text += text;
    return;
  }
  out.push({ kind, text });
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

export function tokenizeCode(code: string, lang?: string): CodeToken[] {
  if (!code) return [];
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: 'plain', text: code }];
  }

  const cleanLang = (lang ?? '').trim().toLowerCase();
  const useHashComment = HASH_COMMENT_LANGS.has(cleanLang);
  const isJson = cleanLang === 'json';
  const out: CodeToken[] = [];
  let i = 0;

  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];

    // Line comments (// or #)
    if ((ch === '/' && next === '/') || (useHashComment && ch === '#')) {
      const end = code.indexOf('\n', i);
      const stop = end === -1 ? code.length : end;
      pushToken(out, 'comment', code.slice(i, stop));
      i = stop;
      continue;
    }

    // Block comments (/* ... */)
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? code.length : end + 2;
      pushToken(out, 'comment', code.slice(i, stop));
      i = stop;
      continue;
    }

    // Strings ("...", '...', `...`)
    if (ch === '"' || ch === '\'' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j += 1;
          break;
        }
        if (quote !== '`' && code[j] === '\n') {
          break;
        }
        j += 1;
      }
      const raw = code.slice(i, j);
      if (isJson && quote === '"') {
        let k = j;
        while (k < code.length && (code[k] === ' ' || code[k] === '\t')) k += 1;
        pushToken(out, code[k] === ':' ? 'prop' : 'string', raw);
      } else {
        pushToken(out, 'string', raw);
      }
      i = j;
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      let j = i + 1;
      if (ch === '0' && (next === 'x' || next === 'X')) {
        j = i + 2;
        while (j < code.length && /[0-9a-fA-F_]/.test(code[j])) j += 1;
      } else {
        while (j < code.length && (isDigit(code[j]) || code[j] === '.' || code[j] === '_')) j += 1;
      }
      pushToken(out, 'number', code.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers, keywords, types, function calls
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < code.length && isIdentPart(code[j])) j += 1;
      const word = code.slice(i, j);
      if (KEYWORDS.has(word)) {
        pushToken(out, 'keyword', word);
      } else if (BUILTIN_TYPES.has(word)) {
        pushToken(out, 'type', word);
      } else if (code[j] === '(') {
        pushToken(out, 'func', word);
      } else if (word[0] >= 'A' && word[0] <= 'Z' && /[a-z]/.test(word)) {
        pushToken(out, 'type', word);
      } else {
        pushToken(out, 'plain', word);
      }
      i = j;
      continue;
    }

    pushToken(out, 'plain', ch);
    i += 1;
  }

  return out;
}
