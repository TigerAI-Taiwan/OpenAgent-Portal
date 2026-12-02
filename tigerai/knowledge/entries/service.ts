// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { randomUUID } from "node:crypto";
import { ServiceError } from "../../accounts/service";
import { getDb, inTransaction, readSnapshot } from "../../db/store";
import { activeActor, canReadSources, resolveSource, sourceKey, type BrainActor, type Source, type SourceKey, type SourceRef } from "../sources";
import { canManage, confirmationSet, groupExists, mayConfirm } from "./review";

const types = ["decision", "commitment", "rule", "fact"] as const;
type EntryType = (typeof types)[number];
type Status = "candidate" | "confirmed" | "withdrawn";
interface Entry {
  id: string; type: EntryType; content: string; group_id: string | null; writer_id: string;
  status: Status; previous_status: Status | null; revision: number; created_at: number;
  valid_from: number | null; valid_to: number | null; confirmed_at: number | null; withdrawn_at: number | null;
}
interface RuleVersion { ruleId: string; effectiveFrom: number; publishedAt: number | null }
interface Completion { proposedBy: string; proposedAt: number; completedAt: number | null }
interface Report { id: string; kind: string; text: string; createdAt: number }
interface Entity { id: string; name: string; qualifier: string }

export const missing = () => new ServiceError("not_found", "No such entry or source", 404);
const invalid = (msg: string) => new ServiceError("invalid_entry", msg, 400);
const conflict = () => new ServiceError("entry_changed", "Entry changed or action no longer applies", 409);
const forbidden = () => new ServiceError("forbidden", "You cannot perform this action", 403);

function actorOf(userId: string): BrainActor {
  const actor = activeActor(userId);
  if (!actor) throw forbidden();
  return actor;
}

function string(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw invalid("Invalid text field");
  return value.trim();
}

function date(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid("Use YYYY-MM-DD");
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) throw invalid("Invalid calendar date");
  return ms;
}

function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw invalid("Invalid list");
  return value;
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid("Expected an object");
  return value as Record<string, unknown>;
}

function sourceRef(value: unknown): SourceRef {
  const input = object(value);
  if (typeof input.seq !== "number" || !Number.isSafeInteger(input.seq) || input.seq < 1) throw invalid("Invalid message sequence");
  return { roomId: string(input.roomId, 128), seq: input.seq };
}

function checkedSources(actor: BrainActor, refs: SourceRef[]): Source[] {
  if (!canReadSources(actor.id, refs)) throw missing();
  return refs.map((ref) => {
    const source = resolveSource(ref);
    if (!source) throw missing();
    return source;
  });
}

/** Every ancestor is a necessary dependency. A withdrawn or inaccessible ancestor blocks the whole view. */
function entrySources(entry: Entry, actor: BrainActor): Source[] | undefined {
  const db = getDb();
  if (entry.group_id !== null && !groupExists(entry.group_id)) return;
  const nodes = db.prepare(`
    WITH RECURSIVE required(id) AS (
      SELECT ?
      UNION
      SELECT d.parent_id FROM brain_dependencies d JOIN required r ON d.entry_id=r.id
    )
    SELECT r.id, e.status, e.group_id, s.room_id AS roomId, s.seq
    FROM required r LEFT JOIN brain_entries e ON e.id=r.id LEFT JOIN brain_sources s ON s.entry_id=r.id
  `).all(entry.id) as (SourceRef & { id: string; status: Status | null; group_id: string | null })[];
  if (!nodes.length || !canReadSources(actor.id, nodes)) return;
  const resolved = new Map<SourceKey, Source>();
  for (const node of nodes) {
    if (!node.status || (node.id !== entry.id && node.status !== "confirmed") ||
        (node.group_id !== null && !groupExists(node.group_id)) || !node.roomId) return;
    const source = resolveSource(node);
    if (!source) return;
    resolved.set(sourceKey(source.roomId, source.seq), source);
  }
  const sources = [...resolved.values()];
  const candidate = entry.status === "candidate" || entry.previous_status === "candidate";
  if (candidate && actor.id !== entry.writer_id && actor.role !== "admin") {
    if (entry.group_id === null) return;
    const { raw, eligible } = confirmationSet(entry.group_id, sources, excludedPeople(entry, sources));
    if (![...raw, ...eligible].some(({ id }) => id === actor.id)) return;
  }
  return sources;
}

function row(id: string): Entry | undefined {
  return getDb().prepare("SELECT * FROM brain_entries WHERE id=?").get(id) as Entry | undefined;
}

function requireEntry(id: string, actor: BrainActor) {
  const entry = row(id);
  const sources = entry && entrySources(entry, actor);
  if (!entry || !sources) throw missing();
  return { entry, sources };
}

function excludedPeople(entry: Entry, sources: Source[], proposer?: string): Set<string> {
  const ids = new Set([entry.writer_id, ...sources.map((s) => s.authorId)]);
  if (proposer) ids.add(proposer);
  return ids;
}

function ruleOf(id: string): RuleVersion | undefined {
  return getDb().prepare(`SELECT rule_id AS ruleId, effective_from AS effectiveFrom, published_at AS publishedAt
    FROM brain_rule_versions WHERE entry_id=?`).get(id) as RuleVersion | undefined;
}

function completionOf(id: string): Completion | undefined {
  return getDb().prepare(`SELECT proposed_by AS proposedBy, proposed_at AS proposedAt, completed_at AS completedAt
    FROM brain_completions WHERE entry_id=?`).get(id) as Completion | undefined;
}

function view(entry: Entry, sources: Source[], actor: BrainActor, now: number) {
  const db = getDb();
  const manage = canManage(actor, entry.group_id);
  const completion = completionOf(entry.id);
  const reviewers = excludedPeople(entry, sources, completion?.proposedBy);
  const canReview = (entry.status === "candidate" || (completion && completion.completedAt === null))
    && mayConfirm(actor, entry.group_id, sources, reviewers);
  const rule = ruleOf(entry.id);
  const status: Status | "scheduled" | "expired" = entry.status !== "confirmed" ? entry.status :
    entry.valid_from !== null && now < entry.valid_from ? "scheduled" :
    entry.type !== "commitment" && entry.valid_to !== null && now >= entry.valid_to ? "expired" : "confirmed";
  const reports = db.prepare(`SELECT id, kind, text, created_at AS createdAt FROM brain_reports
    WHERE entry_id=? AND (author_id=? OR ?=1) ORDER BY created_at, id`).all(entry.id, actor.id, Number(manage)) as Report[];
  const entities = db.prepare(`SELECT id, name, qualifier FROM brain_entities e
    WHERE e.entry_id=? OR EXISTS (SELECT 1 FROM brain_entity_refs r WHERE r.entry_id=? AND r.entity_id=e.id)
    ORDER BY name, qualifier, id`).all(entry.id, entry.id) as Entity[];
  const confirmedCommitment = entry.type === "commitment" && entry.confirmed_at !== null;
  return {
    id: entry.id, type: entry.type, content: entry.content, scope: entry.group_id === null
      ? { kind: "company" as const } : { kind: "dept" as const, groupId: entry.group_id },
    status, storedStatus: entry.status, revision: entry.revision, createdAt: entry.created_at,
    validFrom: entry.valid_from, validTo: entry.valid_to, sources, entities, reports, rule,
    completion: completion && { proposedAt: completion.proposedAt, completedAt: completion.completedAt },
    dueUnknown: confirmedCommitment && entry.valid_to === null,
    overdue: confirmedCommitment && status === "confirmed" && completion?.completedAt == null
      && entry.valid_to !== null && now >= entry.valid_to,
    actions: {
      confirm: entry.status === "candidate" && !!canReview,
      validity: entry.status !== "withdrawn" && manage,
      withdraw: entry.status !== "withdrawn" && (actor.role === "admin" || manage),
      restore: entry.status === "withdrawn" && actor.role === "admin",
      proposeCompletion: entry.status === "confirmed" && entry.type === "commitment" && !completion && (manage || actor.id === entry.writer_id),
      complete: entry.status === "confirmed" && !!completion && completion.completedAt === null && !!canReview,
      report: entry.status !== "withdrawn",
    },
  };
}

export type EntryView = ReturnType<typeof view>;

export function listEntries(userId: string, now = Date.now()): EntryView[] {
  return readSnapshot(() => {
    const actor = actorOf(userId);
    const entries = getDb().prepare("SELECT * FROM brain_entries ORDER BY created_at DESC, id").all() as Entry[];
    return entries.flatMap((entry) => {
      const sources = entrySources(entry, actor);
      return sources ? [view(entry, sources, actor, now)] : [];
    });
  });
}

export function getEntry(userId: string, id: string, now = Date.now()): EntryView {
  return readSnapshot(() => {
    const actor = actorOf(userId);
    const { entry, sources } = requireEntry(id, actor);
    return view(entry, sources, actor, now);
  });
}

export function getRuleAsOf(userId: string, ruleId: string, effectiveOn: number, knownAt: number): EntryView {
  return readSnapshot(() => {
    const actor = actorOf(userId);
    const versions = getDb().prepare(`
      SELECT e.* FROM brain_rule_versions v JOIN brain_entries e ON e.id=v.entry_id
      WHERE v.rule_id=? AND e.status='confirmed' AND v.published_at<=? AND v.effective_from<=?
        AND (e.valid_to IS NULL OR e.valid_to>?)
      ORDER BY v.effective_from DESC, v.published_at DESC, v.publication_order DESC
    `).all(ruleId, knownAt, effectiveOn, effectiveOn) as Entry[];
    for (const entry of versions) {
      const sources = entrySources(entry, actor);
      if (sources) return view(entry, sources, actor, effectiveOn);
    }
    throw missing();
  });
}

export function createEntry(userId: string, input: Record<string, unknown>, now = Date.now()): EntryView {
  return insertEntry(userId, input, now);
}

/** Internal extraction path. The caller has verified the quotation and holds the publication transaction. */
export function createExtractedCandidate(userId: string, id: string, source: Source, type: string, content: string, now: number) {
  if (row(id)) return;
  insertEntry(userId, {
    type, content, sources: [source], scope: { kind: "dept", groupId: source.groupId },
    ...(type === "rule" ? { effectiveFrom: new Date(source.ts).toISOString().slice(0, 10) } : {}),
  }, now, { id, writerId: source.authorId });
}

function insertEntry(userId: string, input: Record<string, unknown>, now: number, generated?: { id: string; writerId: string }): EntryView {
  return inTransaction(() => {
    const actor = actorOf(userId);
    const db = getDb();
    const type = types.find((t) => t === input.type);
    if (!type) throw invalid("Unknown entry type");
    const content = string(input.content, 4000);
    const refs = array(input.sources, 32).map(sourceRef);
    const sources = checkedSources(actor, refs);
    if (new Set<SourceKey>(sources.map((s) => sourceKey(s.roomId, s.seq))).size !== sources.length) throw invalid("Duplicate source");
    const scope = object(input.scope);
    if (scope.kind !== "company" && scope.kind !== "dept") throw invalid("Unknown scope");
    const groupId = scope.kind === "dept" ? string(scope.groupId, 128) : null;
    if (groupId !== null && !groupExists(groupId)) throw missing();
    const validFrom = date(input.validFrom);
    const validTo = date(input.validTo);
    if (validFrom !== null && validTo !== null && validFrom >= validTo) throw invalid("Invalid validity range");
    const deps = new Set(array(input.dependencies ?? [], 32).map((v) => string(v, 128)));
    const id = generated?.id ?? randomUUID();
    let ruleId: string = id;
    if (input.ruleId != null) {
      if (type !== "rule") throw invalid("Only rules have versions");
      ruleId = string(input.ruleId, 128);
      const root = requireEntry(ruleId, actor).entry;
      if (ruleOf(ruleId)?.ruleId !== ruleId || root.group_id !== groupId) throw missing();
      deps.add(ruleId);
    }
    const effectiveFrom = date(input.effectiveFrom) ?? validFrom;
    if (type === "rule" && (effectiveFrom === null || (validTo !== null && effectiveFrom >= validTo))) {
      throw invalid("Rules require an effective date before their validity ends");
    }
    const entityRefs = new Set(array(input.entityRefs ?? [], 32).map((v) => string(v, 128)));
    const entityOwner = db.prepare("SELECT entry_id FROM brain_entities WHERE id=?");
    for (const entityId of entityRefs) {
      const anchor = entityOwner.get(entityId) as { entry_id: string } | undefined;
      if (!anchor) throw missing();
      deps.add(anchor.entry_id);
    }
    for (const parentId of deps) {
      if (requireEntry(parentId, actor).entry.status !== "confirmed") throw conflict();
    }
    const entities = new Map<string, Entity>();
    for (const value of array(input.entities ?? [], 32)) {
      const entity = object(value);
      const name = string(entity.name, 128).normalize("NFKC");
      const qualifier = string(entity.qualifier, 256).normalize("NFKC");
      entities.set(JSON.stringify([name, qualifier]), { id: randomUUID(), name, qualifier });
    }
    db.prepare(`INSERT INTO brain_entries (id,type,content,group_id,writer_id,created_at,valid_from,valid_to)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, type, content, groupId, generated?.writerId ?? actor.id, now, type === "rule" ? effectiveFrom : validFrom, validTo);
    const insertSource = db.prepare("INSERT INTO brain_sources VALUES (?,?,?,'entry')");
    for (const ref of refs) insertSource.run(id, ref.roomId, ref.seq);
    const dependency = db.prepare("INSERT INTO brain_dependencies VALUES (?,?)");
    for (const parentId of deps) dependency.run(id, parentId);
    const insertEntityRef = db.prepare("INSERT INTO brain_entity_refs VALUES (?,?)");
    for (const entityId of entityRefs) insertEntityRef.run(id, entityId);
    const entityInsert = db.prepare("INSERT INTO brain_entities VALUES (?,?,?,?)");
    for (const entity of entities.values()) entityInsert.run(entity.id, id, entity.name, entity.qualifier);
    if (type === "rule") db.prepare("INSERT INTO brain_rule_versions (entry_id,rule_id,effective_from) VALUES (?,?,?)").run(id, ruleId, effectiveFrom);
    const result = requireEntry(id, actor);
    return view(result.entry, result.sources, actor, now);
  });
}

/** Shared withdrawal transition. The caller must authorize the entry in its write transaction. */
export function withdrawEntry(id: string, now: number): void {
  getDb().prepare(`UPDATE brain_entries SET previous_status=status, status='withdrawn', withdrawn_at=?,
    revision=revision+1 WHERE id=? AND status<>'withdrawn'`).run(now, id);
}

export function changeEntry(userId: string, id: string, input: Record<string, unknown>, now = Date.now()): EntryView {
  return inTransaction(() => {
    const actor = actorOf(userId);
    const { entry, sources } = requireEntry(id, actor);
    const db = getDb();
    if (entry.revision !== input.revision) throw conflict();
    const options = view(entry, sources, actor, now).actions;
    switch (input.action) {
      case "confirm":
      case "complete": {
        if (excludedPeople(entry, sources, completionOf(id)?.proposedBy).has(actor.id)) {
          throw new ServiceError("self_confirm", "Authors cannot confirm their own statements", 403);
        }
        if (input.action === "confirm") {
          if (!options.confirm) throw forbidden();
          db.prepare("UPDATE brain_entries SET status='confirmed', reviewer_id=?, confirmed_at=? WHERE id=?").run(actor.id, now, id);
          if (entry.type === "rule") db.prepare(`
            UPDATE brain_rule_versions SET published_at=?,
              publication_order=(SELECT COALESCE(MAX(publication_order),0)+1 FROM brain_rule_versions)
            WHERE entry_id=?
          `).run(now, id);
        } else {
          if (!options.complete) throw forbidden();
          db.prepare("UPDATE brain_completions SET completed_by=?, completed_at=? WHERE entry_id=?").run(actor.id, now, id);
        }
        break;
      }
      case "withdraw":
        if (!options.withdraw) throw forbidden();
        withdrawEntry(id, now);
        return view(row(id)!, sources, actor, now);
      case "restore":
        if (!options.restore || !entry.previous_status) throw forbidden();
        db.prepare("UPDATE brain_entries SET status=previous_status, previous_status=NULL, withdrawn_at=NULL WHERE id=?").run(id);
        break;
      case "proposeCompletion": {
        if (!options.proposeCompletion) throw conflict();
        const ref = sourceRef(input.source);
        checkedSources(actor, [ref]);
        db.prepare("INSERT INTO brain_sources VALUES (?,?,?,'completion')").run(id, ref.roomId, ref.seq);
        db.prepare("INSERT INTO brain_completions VALUES (?,?,?,NULL,NULL)").run(id, actor.id, now);
        break;
      }
      case "validity": {
        if (!options.validity) throw forbidden();
        const from = input.validFrom === undefined ? entry.valid_from : date(input.validFrom);
        const to = input.validTo === undefined ? entry.valid_to : date(input.validTo);
        if ((entry.type === "rule" && from !== entry.valid_from) ||
          (from !== null && to !== null && from >= to) ||
          (entry.type === "commitment" && entry.valid_to !== null && to === null)) throw invalid("Invalid validity change");
        db.prepare("UPDATE brain_entries SET valid_from=?, valid_to=? WHERE id=?").run(from, to, id);
        break;
      }
      case "report": {
        if (!options.report) throw forbidden();
        const kind = input.kind;
        if (kind !== "error" && kind !== "correction") throw invalid("Unknown report kind");
        db.prepare("INSERT INTO brain_reports VALUES (?,?,?,?,?,?)").run(randomUUID(), id, actor.id, kind, string(input.text, 2000), now);
        // Private reports cannot affect a revision exposed to other readers.
        return view(entry, sources, actor, now);
      }
      default: throw invalid("Unknown entry action");
    }
    db.prepare("UPDATE brain_entries SET revision=revision+1 WHERE id=?").run(id);
    const result = requireEntry(id, actor);
    return view(result.entry, result.sources, actor, now);
  });
}

/** Search enrichment from active, confirmed facts whose complete provenance is readable. */
export function factSearchTerms(actor: BrainActor, now: number) {
  const rows = getDb().prepare(`
    SELECT * FROM brain_entries WHERE type='fact' AND status='confirmed'
      AND (valid_from IS NULL OR valid_from<=?) AND (valid_to IS NULL OR valid_to>?)
    ORDER BY id
  `).all(now, now) as Entry[];
  const direct = getDb().prepare("SELECT room_id AS roomId, seq FROM brain_sources WHERE entry_id=? ORDER BY seq");
  return rows.flatMap((entry) => entrySources(entry, actor)
    ? [{ text: entry.content, sources: direct.all(entry.id) as SourceRef[] }]
    : []);
}
