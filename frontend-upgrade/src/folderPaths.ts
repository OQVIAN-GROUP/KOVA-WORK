export function normalizeFolderPath(path: string): string {
  let clean = path.trim().replace(/^(?:\\\\\?\\|\/\/\?\/)/, '').replace(/\\/g, '/');
  if (clean.length > 1 && !/^[a-zA-Z]:\/$/.test(clean)) {
    clean = clean.replace(/\/+$/, '');
  }
  if (/^[a-zA-Z]:\//.test(clean)) {
    clean = clean.toLowerCase();
  }
  return clean;
}

export function findMatchingFolder(list: readonly string[], candidate: string): string | undefined {
  if (!candidate.trim()) return undefined;
  const target = normalizeFolderPath(candidate);
  return list.find(entry => normalizeFolderPath(entry) === target);
}
