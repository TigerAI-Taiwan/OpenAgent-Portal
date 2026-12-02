// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { randomUUID } from "node:crypto";
import { ceModel, modelTarget, runModel, type BrainModel } from "../../brain/model";
import { brainEnabled } from "../../config";
import { getDb, inTransaction, readSnapshot } from "../../db/store";
import { extractionPrompt, messageInput, prepareCandidates, publishCandidates } from "../extract/batch";
import { factPrompt, prepareCards, publishCards } from "../fact-cards/service";
import { snapshotPractices } from "../graph/practice";
import { canReadSources, resolveSource, type Source } from "../sources";
import { allowedRooms, config, jobs, MAX_ATTEMPTS, requireAdmin, type Config, type Job } from "./settings";

const LEASE_MS = 60_000;
const BATCH = 8;
const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short" });
const localHour = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Taipei", hour: "2-digit", hourCycle: "h23" });
const settled = new Set(["done", "limit", "blocked", "model_changed"]);
type State = { token: string | null; expires: number; epoch: number; day: string | null; config_revision: number | null; used: number; result: string | null; updated_at: number | null; status_owner: string | null; owner_used: number };
type Cursor = { job: Job; room_id: string; seq: number; pending_to: number | null; attempts: number };
type Lease = { token: string; settings: Config; day: string; cutoff: number; checkModel: boolean };
type Batch = { cursor: Cursor; sources: Source[]; through: number; epoch: number };

function state(): State {
  return getDb().prepare("SELECT * FROM brain_night_state WHERE id=1").get() as State;
}

export function nightStatus(userId: string) {
  return readSnapshot(() => {
    requireAdmin(userId);
    const c = config();
    if (c.owner !== userId) return null;
    const s = state();
    const rooms = new Set(allowedRooms(c).map(({ id }) => id));
    const needsReview = (getDb().prepare("SELECT job,room_id,seq,pending_to,attempts FROM brain_night_cursor WHERE attempts>=?")
      .all(MAX_ATTEMPTS) as Cursor[]).filter((row) => rooms.has(row.room_id) && c[row.job]);
    if (s.status_owner !== userId) return { running: false, day: null, used: 0, result: null, updatedAt: null, needsReview };
    return { running: !!s.token && s.expires > Date.now(), day: s.day, used: s.owner_used, result: s.result, updatedAt: s.updated_at, needsReview };
  });
}

export function retryBlocked(userId: string, job: unknown, roomId: unknown) {
  return inTransaction(() => {
    requireAdmin(userId);
    const c = config();
    if (c.owner !== userId || !allowedRooms(c).some((room) => room.id === roomId)) return undefined;
    if ((job !== "extract" && job !== "facts") || !c[job]) return false;
    return !!getDb().prepare("UPDATE brain_night_cursor SET attempts=0 WHERE job=? AND room_id=? AND attempts>=?")
      .run(job, roomId as string, MAX_ATTEMPTS).changes;
  });
}

function acquire(now: number, checkModel: boolean, scheduled: boolean): Lease | undefined {
  if (!brainEnabled()) return;
  return inTransaction(() => {
    const settings = config();
    if ((!settings.extract && !settings.facts) || !allowedRooms(settings).length) return;
    const s = state();
    if (s.token && s.expires > now) return;
    const day = localDate.format(now);
    if (scheduled && (Number(localHour.format(now)) < 2 ||
        (s.day === day && s.config_revision === settings.revision && s.result && settled.has(s.result)))) return;
    const db = getDb();
    const ownerUsed = s.day === day && s.status_owner === settings.owner ? s.owner_used : 0;
    if (checkModel && (!settings.modelTarget || settings.modelTarget !== modelTarget())) {
      db.prepare(`UPDATE brain_night_state SET used=CASE WHEN day=? THEN used ELSE 0 END,day=?,
        config_revision=?,result='model_changed',updated_at=?,status_owner=?,owner_used=? WHERE id=1`)
        .run(day, day, settings.revision, now, settings.owner, ownerUsed);
      return;
    }
    const token = randomUUID();
    const cutoff = (db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM room_messages").get() as { seq: number }).seq;
    db.prepare(`UPDATE brain_night_state SET token=?,expires=?,used=CASE WHEN day=? THEN used ELSE 0 END,
      day=?,config_revision=?,result='running',updated_at=?,status_owner=?,owner_used=? WHERE id=1`)
      .run(token, now + LEASE_MS, day, day, settings.revision, now, settings.owner, ownerUsed);
    return { token, settings, day, cutoff, checkModel };
  });
}

function live(lease: Lease, now: number) {
  const s = state();
  return brainEnabled() && s.token === lease.token && s.expires > now &&
    config().revision === lease.settings.revision && (!lease.checkModel || modelTarget() === lease.settings.modelTarget) && allowedRooms(lease.settings).length > 0;
}

function nextBatch(lease: Lease, now: number): Batch | "disabled" | "limit" | "done" | "blocked" {
  return inTransaction(() => {
    if (!live(lease, now)) return "disabled";
    const s = state();
    const remaining = lease.settings.limit - s.used;
    if (remaining <= 0) {
      if (lease.settings.extract) snapshotPractices(lease.day, now);
      return "limit";
    }
    const db = getDb();
    const rooms = new Set(allowedRooms(lease.settings).map((room) => room.id));
    const cursors = (db.prepare("SELECT * FROM brain_night_cursor ORDER BY seq,job,room_id").all() as Cursor[])
      .filter((cursor) => rooms.has(cursor.room_id) && jobs.includes(cursor.job) && lease.settings[cursor.job]);
    const select = db.prepare(`
      SELECT m.room_id AS roomId,m.seq,m.author_id AS authorId,m.text,m.ts,r.unit_id AS groupId
      FROM room_messages m JOIN users u ON u.id=m.author_id JOIN rooms r ON r.id=m.room_id
      WHERE m.room_id=? AND m.seq>? AND m.seq<=? AND m.kind='human' AND u.is_vendor=0
      ORDER BY m.seq LIMIT ?
    `);
    let delayedForBudget = false;
    for (const cursor of cursors) {
      if (cursor.attempts >= MAX_ATTEMPTS) continue;
      const sources = select.all(cursor.room_id, cursor.seq, cursor.pending_to ?? lease.cutoff,
        cursor.pending_to === null ? Math.min(BATCH, remaining) : BATCH) as Source[];
      if (sources.length > remaining) {
        delayedForBudget = true;
        continue;
      }
      if (!sources.length) {
        // A purged pending range has no surviving content to process.
        if (cursor.pending_to !== null) advance(cursor, cursor.pending_to);
        continue;
      }
      const through = cursor.pending_to ?? sources.at(-1)!.seq;
      db.prepare("UPDATE brain_night_cursor SET pending_to=? WHERE job=? AND room_id=?").run(through, cursor.job, cursor.room_id);
      db.prepare("UPDATE brain_night_state SET used=used+?,owner_used=owner_used+?,expires=?,updated_at=? WHERE id=1")
        .run(sources.length, sources.length, now + LEASE_MS, now);
      return { cursor, sources, through, epoch: s.epoch };
    }
    if (lease.settings.extract) snapshotPractices(lease.day, now);
    return cursors.some((cursor) => cursor.attempts >= MAX_ATTEMPTS) ? "blocked" : delayedForBudget ? "limit" : "done";
  });
}

function advance(cursor: Cursor, through: number) {
  getDb().prepare("UPDATE brain_night_cursor SET seq=?,pending_to=NULL,attempts=0 WHERE job=? AND room_id=?")
    .run(through, cursor.job, cursor.room_id);
}

export async function runNight({ model, clock = Date.now, scheduled = false }: { model?: BrainModel; clock?: () => number; scheduled?: boolean } = {}) {
  const lease = acquire(clock(), !model, scheduled);
  if (!lease) return "unavailable";
  let result = "interrupted";
  try {
    const selectedModel = model ?? ceModel(lease.settings.owner, lease.settings.model, lease.settings.modelTarget);
    for (;;) {
      const batch = nextBatch(lease, clock());
      if (typeof batch === "string") return result = batch;
      const extraction = batch.cursor.job === "extract";
      let publish: (() => void) | undefined;
      const controller = new AbortController();
      const watch = setInterval(() => {
        try {
          if (!live(lease, clock()) || state().epoch !== batch.epoch) controller.abort();
        } catch {
          controller.abort();
        }
      }, 500);
      watch.unref();
      try {
        const raw = await runModel(lease.settings.owner, selectedModel, extraction ? "extract" : "fact-cards",
          extraction ? extractionPrompt : factPrompt, messageInput(batch.sources), controller.signal);
        if (extraction) {
          const prepared = prepareCandidates(raw, batch.sources);
          publish = () => publishCandidates(lease.settings.owner, prepared, clock());
        } else {
          const prepared = prepareCards(raw, batch.sources);
          publish = () => publishCards(prepared);
        }
      } catch { /* Record only a bounded status and retry count. */ }
      finally { clearInterval(watch); }
      const step = inTransaction(() => {
        const now = clock();
        if (!live(lease, now) || state().epoch !== batch.epoch ||
            !allowedRooms(lease.settings).some(({ id }) => id === batch.cursor.room_id) ||
            !canReadSources(lease.settings.owner, batch.sources) ||
            batch.sources.some((source) => {
              const current = resolveSource(source);
              return !current || current.text !== source.text || current.authorId !== source.authorId || current.groupId !== source.groupId;
            })) return "invalidated";
        if (!publish) {
          getDb().prepare("UPDATE brain_night_cursor SET attempts=attempts+1 WHERE job=? AND room_id=?")
            .run(batch.cursor.job, batch.cursor.room_id);
          return batch.cursor.attempts + 1 >= MAX_ATTEMPTS ? "needs_review" : "retry";
        }
        publish();
        advance(batch.cursor, batch.through);
        return "next";
      });
      if (step !== "next") return result = step;
    }
  } finally {
    getDb().prepare("UPDATE brain_night_state SET token=NULL,expires=0,result=?,updated_at=? WHERE id=1 AND token=?")
      .run(result, clock(), lease.token);
  }
}
