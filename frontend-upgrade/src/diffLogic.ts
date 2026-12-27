export type ParsedDiffFile = {
  file: string;
  adds: number;
  dels: number;
  lines: string[];
};

export type DiffLineKind = 'context' | 'add' | 'del';

export type SplitDiffCell = {
  lineNo: number | null;
  text: string;
  kind: DiffLineKind;
};

export type SplitDiffRow =
  | { type: 'hunk'; text: string }
  | { type: 'meta'; text: string }
  | { type: 'row'; left: SplitDiffCell | null; right: SplitDiffCell | null };

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function unquoteGitPath(value: string): string {
  let text = value.trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1);
  }
  return text.replace(/(?:\\[0-7]{1,3})+|\\[\\"trnbfv]/g, escape => {
    if (/^\\[0-7]/.test(escape)) {
      const bytes = [...escape.matchAll(/\\([0-7]{1,3})/g)].map(match => Number.parseInt(match[1], 8));
      return new TextDecoder().decode(Uint8Array.from(bytes));
    }
    return ({ '\\\\': '\\', '\\"': '"', '\\t': '\t', '\\r': '\r', '\\n': '\n', '\\b': '\b', '\\f': '\f', '\\v': '\v' } as Record<string, string>)[escape];
  });
}

function diffHeaderFile(lines: readonly string[], header: string): string {
  const plusLine = lines.find(line => line.startsWith('+++ '));
  if (plusLine) {
    const plusPath = unquoteGitPath(plusLine.slice(4));
    if (plusPath !== '/dev/null') return plusPath.replace(/^b\//, '');
  }

  const quoted = header.match(/^"(?:[^"\\]|\\.)*" "(?:[^"\\]|\\.)*"$/);
  if (quoted) {
    const split = header.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/);
    if (split) {
      return unquoteGitPath(split[2]).replace(/^b\//, '');
    }
  }

  const match = header.match(/^a\/(.+) b\/(.+)$/);
  if (match) return match[2];
  return header.match(/ b\/(.+)$/)?.[1] ?? header.slice(0, 80);
}

export function parseDiffFiles(raw: string): ParsedDiffFile[] {
  if (!raw.trim()) return [];
  const chunks = raw.split(/^diff --git /m).filter(Boolean);
  return chunks.map(chunk => {
    const lines = chunk.split('\n');
    const header = lines[0] ?? '';
    const file = diffHeaderFile(lines, header);
    let adds = 0;
    let dels = 0;
    const body = lines.slice(1).filter(l => !l.startsWith('index ') && !l.startsWith('--- ') && !l.startsWith('+++ '));
    for (const l of body) {
      if (l.startsWith('+')) adds += 1;
      else if (l.startsWith('-')) dels += 1;
    }
    return { file, adds, dels, lines: body };
  });
}

/**
 * Parses unified diff body lines (hunks + changes) into side-by-side rows.
 * Deletions and additions inside each change block are paired by order, with
 * leftover lines rendered as empty cells on the opposite side.
 */
export function splitDiffLines(lines: readonly string[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  let dels: SplitDiffCell[] = [];
  let adds: SplitDiffCell[] = [];

  const flush = () => {
    const max = Math.max(dels.length, adds.length);
    for (let i = 0; i < max; i += 1) {
      rows.push({ type: 'row', left: dels[i] ?? null, right: adds[i] ?? null });
    }
    dels = [];
    adds = [];
  };

  for (const rawLine of lines) {
    const line = rawLine ?? '';
    const hunkMatch = line.match(HUNK_RE);
    if (hunkMatch) {
      flush();
      rows.push({ type: 'hunk', text: line });
      oldNo = Number.parseInt(hunkMatch[1], 10);
      newNo = Number.parseInt(hunkMatch[3], 10);
      oldLeft = hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10);
      newLeft = hunkMatch[4] === undefined ? 1 : Number.parseInt(hunkMatch[4], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.trim()) rows.push({ type: 'meta', text: line });
      continue;
    }
    if (line.startsWith('\\')) {
      flush();
      rows.push({ type: 'meta', text: line });
      continue;
    }
    if (oldLeft <= 0 && newLeft <= 0) {
      flush();
      inHunk = false;
      if (line.trim()) rows.push({ type: 'meta', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      adds.push({ lineNo: newNo, text: line.slice(1), kind: 'add' });
      newNo += 1;
      newLeft -= 1;
    } else if (line.startsWith('-')) {
      dels.push({ lineNo: oldNo, text: line.slice(1), kind: 'del' });
      oldNo += 1;
      oldLeft -= 1;
    } else if (line.startsWith(' ')) {
      flush();
      const text = line.slice(1);
      rows.push({
        type: 'row',
        left: { lineNo: oldNo, text, kind: 'context' },
        right: { lineNo: newNo, text, kind: 'context' },
      });
      oldNo += 1;
      newNo += 1;
      oldLeft -= 1;
      newLeft -= 1;
    } else if (line === '' && oldLeft > 0 && newLeft > 0) {
      flush();
      rows.push({
        type: 'row',
        left: { lineNo: oldNo, text: '', kind: 'context' },
        right: { lineNo: newNo, text: '', kind: 'context' },
      });
      oldNo += 1;
      newNo += 1;
      oldLeft -= 1;
      newLeft -= 1;
    } else {
      flush();
      rows.push({ type: 'meta', text: line });
    }
  }
  flush();
  return rows;
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

/**
 * Resolves a clicked/edited file path (possibly absolute or workspace-relative)
 * to a file path present in the current diff list. Prefers exact matches, then
 * suffix-segment matches, then a unique basename match. Returns null when the
 * file is not part of the diff.
 */
export function resolveDiffFile(target: string | null | undefined, files: readonly string[]): string | null {
  if (!target) return null;
  const normalizedTarget = normalizePath(target);
  if (!normalizedTarget) return null;

  const candidates = files
    .map(raw => ({ raw, norm: normalizePath(raw) }))
    .filter(candidate => candidate.norm.length > 0);
  if (candidates.length === 0) return null;

  const exact = candidates.find(candidate => candidate.norm === normalizedTarget);
  if (exact) return exact.raw;

  const targetSegs = normalizedTarget.split('/');

  // Target is a longer path (e.g. absolute) that ends with a diff file path.
  const suffixMatches = candidates.filter(candidate => {
    const segs = candidate.norm.split('/');
    if (segs.length >= targetSegs.length) return false;
    return targetSegs.slice(-segs.length).every((seg, index) => seg === segs[index]);
  });
  if (suffixMatches.length > 0) {
    suffixMatches.sort((a, b) => b.norm.length - a.norm.length || a.raw.localeCompare(b.raw));
    return suffixMatches[0].raw;
  }

  // Target is a shorter path that is a suffix of a diff file path.
  const reverseMatches = candidates.filter(candidate => {
    const segs = candidate.norm.split('/');
    if (targetSegs.length >= segs.length) return false;
    return segs.slice(-targetSegs.length).every((seg, index) => seg === targetSegs[index]);
  });
  if (reverseMatches.length === 1) return reverseMatches[0].raw;

  // Finally fall back to a unique basename match.
  const base = targetSegs[targetSegs.length - 1];
  const baseMatches = candidates.filter(candidate => candidate.norm.split('/').pop() === base);
  return baseMatches.length === 1 ? baseMatches[0].raw : null;
}
