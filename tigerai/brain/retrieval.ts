// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { createHash } from "node:crypto";
import { getDb, readSnapshot } from "../db/store";
import { factSearchTerms } from "../knowledge/entries/service";
import { activeActor, sourceKey, type SourceKey } from "../knowledge/sources";

import { mask, maskOriginal } from "../knowledge/extract/mask";
import { cardSearchTerms } from "../knowledge/fact-cards/service";
export { mask };

export type RawDocument = { room_id: string; seq: number; text: string; terms: string };

/** Read and fingerprint only the current reader's projection. No index survives a request. */
export function corpus(userId: string) {
  return readSnapshot(() => {
    const actor = activeActor(userId);
    if (!actor) return;
    const rows = getDb().prepare(`
      SELECT m.room_id, m.seq, m.text FROM room_members rm JOIN rooms r ON r.id=rm.room_id
      JOIN room_messages m ON m.room_id=r.id JOIN users u ON u.id=m.author_id
      WHERE rm.user_id=? AND r.deleted_at IS NULL AND m.kind='human' AND u.is_vendor=0
      ORDER BY m.room_id, m.seq
    `).all(userId) as Omit<RawDocument, "terms">[];
    const docs = rows.map((row) => ({ ...row, text: maskOriginal(row.text), terms: "" }));
    const bySource = new Map<SourceKey, RawDocument>(docs.map((doc) => [sourceKey(doc.room_id, doc.seq), doc]));
    for (const fact of [...factSearchTerms(actor, Date.now()), ...cardSearchTerms(userId)]) {
      const terms = mask(fact.text);
      for (const source of fact.sources) {
        const doc = bySource.get(sourceKey(source.roomId, source.seq));
        if (doc) doc.terms += "\n" + terms;
      }
    }
    const hash = createHash("sha256");
    for (const doc of docs) hash.update(JSON.stringify(doc) + "\n");
    return { docs, fingerprint: hash.digest("hex") };
  });
}

const han = /^\p{Script=Han}+$/u;
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const words = text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase().match(/\p{Script=Han}+|[a-z0-9]+(?:[._-][a-z0-9]+)*/gu) ?? [];
  for (const word of words) {
    if (!han.test(word)) {
      tokens.push(word);
      continue;
    }
    const chars = [...word];
    for (let i = 0; i < chars.length; i++) {
      tokens.push(chars[i]);
      if (i + 1 < chars.length) tokens.push(chars[i] + chars[i + 1]);
    }
  }
  return tokens;
}

export function bm25(docs: readonly RawDocument[], query: string, limit = 400): RawDocument[] {
  const words = [...new Set(tokenize(query))].slice(0, 256);
  if (!docs.length || !words.length) return [];
  const df = new Map(words.map((word) => [word, 0]));
  let totalLength = 0;
  const indexed = docs.map((doc) => {
    const tokens = tokenize(doc.text + "\n" + doc.terms);
    totalLength += tokens.length;
    const hits = new Map<string, number>();
    for (const word of tokens) {
      if (df.has(word)) hits.set(word, (hits.get(word) ?? 0) + 1);
    }
    for (const word of hits.keys()) df.set(word, df.get(word)! + 1);
    return { doc, length: tokens.length, hits };
  });
  if (!totalLength) return [];
  const avg = totalLength / docs.length;
  const idf = new Map(words.map((word) => [word, Math.log1p((docs.length - df.get(word)! + 0.5) / (df.get(word)! + 0.5))]));
  return indexed.map(({ doc, length, hits }) => {
    let score = 0;
    const norm = 1.2 * (0.25 + 0.75 * length / avg);
    for (const [word, tf] of hits) score += idf.get(word)! * (2.2 * tf) / (tf + norm);
    return { doc, score };
  }).filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.doc.seq - b.doc.seq)
    .slice(0, limit).map(({ doc }) => doc);
}
