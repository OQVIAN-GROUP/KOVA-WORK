export function groupFileHistory<T extends { path: string }>(changes: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (let index = changes.length - 1; index >= 0; index--) {
    const item = changes[index];
    const group = groups.get(item.path) ?? [];
    group.push(item);
    groups.set(item.path, group);
  }
  return [...groups].map(([path, items]) => ({
    path,
    revisions: items.map((item, index) => ({ ...item, revision: items.length - index })),
  }));
}
