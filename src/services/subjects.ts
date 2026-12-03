/** Most names one subject may hold, so chained links ("A like B", "B like C") cannot grow into one over-wide table. */
export const MAX_SUBJECT_NAMES = 6;

/**
 * Groups topics that the agent linked into subjects, for forming tables. Returns, for each topic id, the id that
 * stands for its subject. Topics that many people have are grouped first, so a full subject keeps the popular names.
 * A subject that already has a table is named by that table's topic, so newcomers join it.
 */
export function subjectsOf(links: [string, string][], holders: Map<string, number>, tableTopics: Set<string>): Map<string, string> {
  const held = (id: string) => holders.get(id) ?? 0;
  const members = new Map<string, Set<string>>();
  const groupOf = new Map<string, string>();
  const find = (id: string) => groupOf.get(id) ?? id;
  const size = (root: string) => members.get(root)?.size ?? 1;

  const ordered = links
    .filter(([a, b]) => holders.has(a) && holders.has(b) && a !== b)
    .sort(([a, b], [c, d]) => held(c) + held(d) - (held(a) + held(b)) || `${a}|${b}`.localeCompare(`${c}|${d}`));
  for (const [a, b] of ordered) {
    const [x, y] = [find(a), find(b)];
    if (x === y || size(x) + size(y) > MAX_SUBJECT_NAMES) continue;
    // Two subjects that each have a table already stay apart: nobody is moved between tables.
    const tables = [...(members.get(x) ?? [x]), ...(members.get(y) ?? [y])].filter((id) => tableTopics.has(id));
    if (tables.length > 1) continue;
    const merged = new Set([...(members.get(x) ?? [x]), ...(members.get(y) ?? [y])]);
    members.delete(y);
    members.set(x, merged);
    for (const id of merged) groupOf.set(id, x);
  }

  const subject = new Map<string, string>();
  for (const ids of members.values()) {
    const name = [...ids].find((id) => tableTopics.has(id)) ?? [...ids].sort((a, b) => held(b) - held(a) || a.localeCompare(b))[0]!;
    for (const id of ids) subject.set(id, name);
  }
  return subject;
}
