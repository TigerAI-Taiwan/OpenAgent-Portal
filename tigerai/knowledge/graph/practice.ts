// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { getDb, readSnapshot } from "../../db/store";
import { listEntries, type EntryView } from "../entries/service";
import { mask } from "../extract/mask";

const caseDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short" });

function activeEntries(entries: EntryView[]) {
  const currentRules = new Map<string, EntryView>();
  for (const entry of entries) {
    const rule = entry.rule;
    if (entry.status !== "confirmed" || !rule?.publishedAt) continue;
    const current = currentRules.get(rule.ruleId)?.rule;
    if (!current || rule.effectiveFrom > current.effectiveFrom ||
        (rule.effectiveFrom === current.effectiveFrom && rule.publishedAt > current.publishedAt!)) {
      currentRules.set(rule.ruleId, entry);
    }
  }
  return entries.filter((entry) => entry.status === "confirmed" && (!entry.rule || currentRules.get(entry.rule.ruleId) === entry));
}

/** Capture a daily snapshot once. Call inside the lease transaction. */
export function snapshotPractices(day: string, now: number) {
  const db = getDb();
  db.prepare(`DELETE FROM brain_practice_index WHERE EXISTS (
    SELECT 1 FROM brain_entries WHERE id=entry_id AND status<>'confirmed'
  )`).run();
  db.prepare(`INSERT INTO brain_practice_index(entry_id,revision)
    SELECT id,revision FROM brain_entries WHERE status='confirmed'
    ON CONFLICT(entry_id) DO UPDATE SET revision=excluded.revision WHERE revision<>excluded.revision`).run();
  const inserted = db.prepare("INSERT INTO brain_practice_snapshot_days VALUES(?,?) ON CONFLICT DO NOTHING").run(day, now);
  if (!inserted.changes) return;
  db.prepare(`INSERT INTO brain_practice_snapshots(day,entry_id,revision)
    SELECT ?,entry_id,revision FROM brain_practice_index`).run(day);
}

export function practices(userId: string, day?: string, now = Date.now()) {
  return readSnapshot(() => {
    const capture = day ? getDb().prepare("SELECT captured_at FROM brain_practice_snapshot_days WHERE day=?").get(day) as
      { captured_at: number } | undefined : undefined;
    const entries = listEntries(userId, capture?.captured_at ?? now);
    if (day && !capture) return [];
    const captured = day ? new Map((getDb().prepare("SELECT entry_id,revision FROM brain_practice_snapshots WHERE day=?")
      .all(day) as { entry_id: string; revision: number }[]).map(({ entry_id, revision }) => [entry_id, revision])) : undefined;
    const visible = activeEntries(captured ? entries.filter((entry) => captured.get(entry.id) === entry.revision) : entries);
    const clusters = new Map<string, { title: string; entries: EntryView[] }>();
    const neighbors = new Map<string, Map<string, number>>();
    for (const entry of visible) {
      const scope = entry.scope.kind === "dept" ? entry.scope.groupId : null;
      const content = mask(entry.content);
      const topics = entry.entities.length
        ? entry.entities.map(({ id, name, qualifier }) => ({ key: [scope, id], title: mask(name + " · " + qualifier) }))
        : [{ key: [scope, entry.type, content.normalize("NFKC").replace(/\s+/g, " ")], title: content.slice(0, 80) }];
      const topicsById = new Map(topics.map((topic) => [JSON.stringify(topic.key), topic.title]));
      for (const [id, title] of topicsById) {
        if (!clusters.has(id)) clusters.set(id, { title, entries: [] });
        clusters.get(id)!.entries.push(entry);
        const links = neighbors.get(id) ?? new Map<string, number>();
        for (const peer of topicsById.keys()) {
          if (peer !== id) links.set(peer, (links.get(peer) ?? 0) + 1);
        }
        neighbors.set(id, links);
      }
    }
    return [...clusters].map(([id, { title, entries }]) => {
      const rules = entries.filter((entry) => entry.rule);
      const conflict = new Set(rules.map((entry) => entry.content.trim())).size > 1;
      // CE has no case key. Count at most one observation per visible channel and calendar day.
      const cases = new Set(entries.flatMap((entry) => entry.sources.map((source) =>
        JSON.stringify([source.roomId, caseDay.format(source.ts)]))));
      const level: "single" | "observed" | "official" | "conflicted" = conflict ? "conflicted" : rules.length ? "official" : entries.length >= 2 && cases.size >= 2 ? "observed" : "single";
      const related = [...(neighbors.get(id) ?? [])].map(([peer, weight]) => ({ title: clusters.get(peer)!.title, weight }))
        .sort((a, b) => b.weight - a.weight || a.title.localeCompare(b.title));
      return { id, title, level, weight: cases.size, related, evidence: entries.map((entry) => ({
        id: entry.id, type: entry.type, text: mask(entry.content), rule: entry.rule,
        sources: entry.sources.map(({ roomId, seq }) => ({ roomId, seq })),
      })) };
    }).sort((a, b) => b.weight - a.weight || a.title.localeCompare(b.title));
  });
}
