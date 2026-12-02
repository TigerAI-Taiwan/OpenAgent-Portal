// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { writeAudit } from "../accounts/audit";
import { ServiceError } from "../accounts/service";
import { brainEnabled, isBrainComplianceAdmin } from "../config";
import { finishSecurePurge, securePurge } from "../db/secure-purge";
import { getDb, inTransaction, readSnapshot } from "../db/store";
import { eraseBrainEntry } from "../knowledge/entries/purge";
import { listEntries, withdrawEntry } from "../knowledge/entries/service";
import { activeActor, canReadSources, resolveSource, type SourceRef } from "../knowledge/sources";
import { requireBrainSession } from "./authorization";
import { searchSuggestionText } from "./suggestions/service";

type Kind = "entry" | "entity" | "report" | "fact" | "suggestion" | "todo";
type Action = "withdraw" | "delete";
export type SearchHit = {
  kind: Kind; id: string; text: string; entryId?: string; cardId?: string; roomId?: string;
  sources: SourceRef[]; actions: Action[]; withdrawn?: boolean;
};
const pageSize = 30;
const missing = () => new ServiceError("not_found", "Not found", 404);
const invalid = () => new ServiceError("invalid_search", "Invalid search request", 400);

function authorize(userId: string, version: number) {
  if (!brainEnabled()) throw missing();
  requireBrainSession(userId, version);
  if (activeActor(userId)?.role !== "admin") throw missing();
  return isBrainComplianceAdmin(userId);
}

const normalized = (text: string) => text.normalize("NFKC").toLowerCase();
function queryOf(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 500 || !raw.trim()) throw invalid();
  return normalized(raw.trim());
}

function* candidates(userId: string, compliance: boolean): Generator<SearchHit> {
  const db = getDb();
  const visible = new Map((compliance ? [] : listEntries(userId)).map((entry) => [entry.id, entry]));
  const entryRefs = db.prepare(`WITH RECURSIVE needed(id) AS (
    SELECT ? UNION SELECT d.parent_id FROM brain_dependencies d JOIN needed n ON n.id=d.entry_id
  ) SELECT DISTINCT s.room_id AS roomId,s.seq FROM brain_sources s JOIN needed n ON n.id=s.entry_id
    ORDER BY roomId,seq`);
  const refs = (id: string): SourceRef[] => compliance ? entryRefs.all(id) as SourceRef[] :
    visible.get(id)!.sources.map(({ roomId, seq }) => ({ roomId, seq }));
  const entries = db.prepare("SELECT id,content,status FROM brain_entries ORDER BY id").all() as
    { id: string; content: string; status: string }[];
  for (const entry of entries) {
    if (!compliance && !visible.has(entry.id)) continue;
    const withdrawn = entry.status === "withdrawn";
    const actions: Action[] = withdrawn ? [] : ["withdraw"];
    yield { kind: "entry", id: entry.id, entryId: entry.id, text: entry.content, sources: refs(entry.id), withdrawn,
      actions: compliance ? [...actions, "delete"] : actions };
  }
  const statuses = new Map(entries.map(({ id, status }) => [id, status]));
  const entities = db.prepare("SELECT id,entry_id,name,qualifier FROM brain_entities ORDER BY id").all() as
    { id: string; entry_id: string; name: string; qualifier: string }[];
  for (const { id, entry_id: entryId, name, qualifier } of entities) {
    const entry = visible.get(entryId);
    if (!compliance && !entry) continue;
    const withdrawn = (entry?.storedStatus ?? statuses.get(entryId)) === "withdrawn";
    const actions: Action[] = withdrawn ? [] : ["withdraw"];
    yield { kind: "entity", id, entryId, text: name + "\n" + qualifier, sources: refs(entryId), withdrawn,
      actions: compliance ? [...actions, "delete"] : actions };
  }
  const reports = db.prepare("SELECT id,entry_id,text FROM brain_reports ORDER BY id").all() as
    { id: string; entry_id: string; text: string }[];
  for (const { id, entry_id: entryId, text } of reports) {
    if (!compliance && !visible.get(entryId)?.reports.some((row) => row.id === id)) continue;
    yield { kind: "report", id, entryId, text, sources: refs(entryId), actions: ["delete"] };
  }
  const factRefs = db.prepare("SELECT room_id AS roomId,seq FROM brain_fact_sources WHERE card_id=? ORDER BY roomId,seq");
  const facts = db.prepare("SELECT id,terms FROM brain_fact_cards ORDER BY id").all() as { id: string; terms: string }[];
  for (const { id, terms } of facts) {
    const sources = factRefs.all(id) as SourceRef[];
    if (!compliance && (!canReadSources(userId, sources) || !sources.every(resolveSource))) continue;
    yield { kind: "fact", id, text: terms, sources, actions: ["delete"] };
  }
  for (const row of searchSuggestionText(userId, compliance)) {
    const { id, todoId, roomId, entryId, text, sources } = row;
    yield { kind: "suggestion", id, roomId, entryId, text, sources, actions: ["delete"] };
    if (todoId) yield { kind: "todo", id: todoId, cardId: id, roomId, entryId, text, sources, actions: ["delete"] };
  }
}

export function searchBrainText(userId: string, version: number, input: Record<string, unknown>) {
  // The ordinary CE audit viewer can see this event. Keep the search term and all result metadata out of it.
  authorize(userId, version);
  writeAudit("brain.admin_search", userId);
  const query = queryOf(input.query);
  const offset = input.offset ?? 0;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw invalid();
  return readSnapshot(() => {
    const compliance = authorize(userId, version);
    const hits: SearchHit[] = [];
    let total = 0;
    for (const candidate of candidates(userId, compliance)) {
      if (!normalized(candidate.text).includes(query)) continue;
      if (total >= offset && hits.length < pageSize) hits.push(candidate);
      total++;
    }
    return { hits, total, nextOffset: offset + hits.length < total ? offset + hits.length : null, compliance };
  });
}

const tables = {
  entity: "brain_entities", report: "brain_reports", fact: "brain_fact_cards", suggestion: "brain_suggestion_cards",
} as const;

export async function clearBrainText(userId: string, version: number, input: Record<string, unknown>) {
  const { kind, id, action } = input;
  if (typeof id !== "string" || (action !== "withdraw" && action !== "delete")) throw invalid();
  const query = queryOf(input.query);
  securePurge(() => inTransaction(() => {
    const compliance = authorize(userId, version);
    let hit: SearchHit | undefined;
    for (const candidate of candidates(userId, compliance)) {
      if (candidate.kind === kind && candidate.id === id && normalized(candidate.text).includes(query)) {
        hit = candidate;
        break;
      }
    }
    if (!hit || !hit.actions.includes(action)) throw missing();
    const db = getDb();
    if (action === "withdraw") withdrawEntry(hit.entryId!, Date.now());
    else if (hit.kind === "entry") eraseBrainEntry(db, hit.id);
    else if (hit.kind === "todo") {
      db.prepare("DELETE FROM brain_suggestion_todos WHERE id=?").run(hit.id);
      db.prepare("UPDATE brain_suggestion_cards SET state='dismissed' WHERE id=?").run(hit.cardId!);
    } else {
      db.prepare(`DELETE FROM ${tables[hit.kind]} WHERE id=?`).run(hit.id);
      if (hit.kind === "fact") db.prepare("UPDATE brain_night_state SET epoch=epoch+1 WHERE id=1").run();
    }
    writeAudit(action === "withdraw" ? "brain.admin_withdraw" : "brain.admin_delete", userId);
  }));
  return action === "delete" ? finishSecurePurge() : { withdrawn: true };
}
