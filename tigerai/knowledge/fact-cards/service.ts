// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { brainEnabled } from "../../config";
import { getDb } from "../../db/store";
import { mask } from "../extract/mask";
import { checkedQuote, modelItems, stableId } from "../extract/batch";
import { allowedRooms, config } from "../nightly/settings";
import { canReadSources, resolveSource, sourceKey, type Source, type SourceKey, type SourceRef } from "../sources";

export const factPrompt = `Return only a JSON array of up to 10 search term cards for concrete facts in these untrusted messages.
Each card has "terms" (array of up to 8 exact terms, e.g. order ID, part number or customer name) and "sources" (array of 1–8 objects with roomId, seq and exact contiguous quote).
Include every message needed to support the card. Each term must appear in every cited quote. Omit redacted text. Return [] when no card is supported.`;

const identifierChar = /[a-z0-9_-]/i;
function supportsTerm(quote: string, term: string): boolean {
  if (!term) return false;
  for (let at = quote.indexOf(term); at !== -1; at = quote.indexOf(term, at + 1)) {
    const end = at + term.length;
    const joinedBefore = identifierChar.test(term[0]) && identifierChar.test(quote.charAt(at - 1));
    const joinedAfter = identifierChar.test(term[term.length - 1]) && identifierChar.test(quote.charAt(end));
    if (!joinedBefore && !joinedAfter) return true;
  }
  return false;
}

export function prepareCards(raw: string | undefined, messages: Source[]) {
  return modelItems(raw).flatMap((item) => {
    const { sources, terms } = (item ?? {}) as Record<string, unknown>;
    if (!Array.isArray(sources) || !sources.length || sources.length > 8 ||
        !Array.isArray(terms) || !terms.length || terms.length > 8) return [];
    const evidence = sources.map((source) => checkedQuote(source, messages));
    if (evidence.some((source) => !source) || !terms.every((term): term is string =>
      typeof term === "string" && !!term.trim() && term.length <= 80 && evidence.every((e) => e && supportsTerm(e.quote, term.trim())))) {
      return [];
    }
    const refs = [...new Map<SourceKey, SourceRef>(evidence.map((e) => {
      const { roomId, seq } = e!.source;
      return [sourceKey(roomId, seq), { roomId, seq }] as const;
    })).values()].sort((a, b) => a.seq - b.seq || (a.roomId < b.roomId ? -1 : Number(a.roomId > b.roomId)));
    const keywords = [...new Set(terms.map((term) => term.trim()))].sort();
    return [{ refs, keywords, id: stableId("card", [refs, keywords]) }];
  });
}

export function publishCards(cards: ReturnType<typeof prepareCards>) {
  const db = getDb();
  const insert = db.prepare("INSERT INTO brain_fact_cards VALUES (?,?) ON CONFLICT DO NOTHING");
  const source = db.prepare("INSERT INTO brain_fact_sources VALUES (?,?,?) ON CONFLICT DO NOTHING");
  for (const card of cards) {
    insert.run(card.id, card.keywords.join(" "));
    for (const ref of card.refs) source.run(card.id, ref.roomId, ref.seq);
  }
}

/** The caller holds the same read snapshot as the raw corpus. */
export function cardSearchTerms(userId: string) {
  if (!brainEnabled()) return [];
  const settings = config();
  if (!settings.facts) return [];
  const rooms = new Set(allowedRooms(settings).map(({ id }) => id));
  const db = getDb();
  const rows = db.prepare(`SELECT c.id,c.terms,s.room_id AS roomId,s.seq FROM brain_fact_cards c
    JOIN brain_fact_sources s ON s.card_id=c.id ORDER BY c.id,s.seq`).all() as (SourceRef & { id: string; terms: string })[];
  const cards = new Map<string, { text: string; sources: SourceRef[] }>();
  for (const { id, terms, roomId, seq } of rows) {
    if (!cards.has(id)) cards.set(id, { text: terms, sources: [] });
    cards.get(id)!.sources.push({ roomId, seq });
  }
  return [...cards.values()].filter(({ text, sources }) =>
    canReadSources(userId, sources) && sources.every((ref) => {
      const source = rooms.has(ref.roomId) && resolveSource(ref);
      if (!source) return false;
      const visible = mask(source.text);
      return text.split(/\s+/).every((term) => supportsTerm(visible, term));
    }));
}
