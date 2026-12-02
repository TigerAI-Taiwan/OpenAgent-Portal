// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { readSnapshot } from "../db/store";
import { canReadSources, recentSources, resolveSource } from "../knowledge/sources";
import { ServiceError } from "../accounts/service";
import { decideSuggestion, generateSuggestions, readSuggestions, readSuggestionTodo } from "../brain/suggestions/service";
import { brainSessionVersion, requireBrainSession } from "../brain/authorization";
import { clearBrainText, searchBrainText } from "../brain/admin-search";
import { ask } from "../brain/genie";
import { maskOriginal } from "../knowledge/extract/mask";
import { practices } from "../knowledge/graph/practice";
import { nightStatus, retryBlocked, runNight } from "../knowledge/nightly/run";
import { reconcileNightScheduler } from "../knowledge/nightly/scheduler";
import { config as nightConfig, requireAdmin, saveSettings, settingsView } from "../knowledge/nightly/settings";
import { brainEnabled } from "../config";
import { changeEntry, createEntry, getEntry, listEntries, getRuleAsOf } from "../knowledge/entries/service";

import { readAuthorizedMap } from "../knowledge/map/authorized";
import { mapSummary, matrix, matrixEvidence, radial, radialEvidence } from "../knowledge/map/map";
import { projectAliases } from "../knowledge/map/relations";

const headers = { "Cache-Control": "no-store" };
const out = (body: unknown, status = 200) => Response.json(body, { status, headers });

/** Called by the TigerAI router after the feature and identity checks. */
export async function brainRoutes(
  method: string, path: string[], req: Request, userId: string,
  parseBody: (req: Request) => Promise<Record<string, unknown>>,
  tokenVersion = brainSessionVersion(userId),
): Promise<Response> {
  if (!brainEnabled()) return out({ error: "Not found" }, 404);
  const readBody = async () => {
    const input = await parseBody(req);
    if (!brainEnabled()) throw new ServiceError("not_found", "Not found", 404);
    requireBrainSession(userId, tokenVersion);
    return input;
  };
  const [resource, id] = path;
  if (resource === "admin-search") {
    if (method === "POST" && path.length === 1) return out(searchBrainText(userId, tokenVersion, await readBody()));
    if (method === "POST" && path.length === 2 && id === "clear") {
      return out(await clearBrainText(userId, tokenVersion, await readBody()));
    }
    return out({ error: "Not found" }, 404);
  }
  if (resource === "nightly") {
    requireAdmin(userId);
    if (path.length === 1 && method === "GET") return out({ ...settingsView(userId), status: nightStatus(userId) });
    if (path.length === 1 && method === "PUT") {
      const saved = saveSettings(userId, await readBody());
      reconcileNightScheduler();
      return out({ ...saved, status: nightStatus(userId) });
    }
    if (path.length === 2 && id === "run" && method === "POST") {
      const settings = nightConfig();
      if (settings.owner !== userId) return out({ error: "Not found" }, 404);
      if (!settings.extract && !settings.facts) return out({ error: "Nightly jobs are disabled" }, 409);
      // Acquire the SQLite lease before yielding. The console polls the durable status.
      void runNight().catch(() => console.error("[tigerai] manual brain nightly pass failed"));
      return out({ status: nightStatus(userId) }, 202);
    }
    if (path.length === 2 && id === "retry" && method === "POST") {
      const { job, roomId } = await readBody();
      const reset = retryBlocked(userId, job, roomId);
      if (reset === undefined) return out({ error: "Not found" }, 404);
      return out({ status: nightStatus(userId) }, reset ? 200 : 409);
    }
  }
  if (resource === "practices" && path.length === 1 && method === "GET") {
    const day = new URL(req.url).searchParams.get("day");
    if (day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return out({ error: "Invalid snapshot date" }, 400);
    return out({ pages: practices(userId, day ?? undefined) });
  }
  if (resource === "suggestions") {
    try {
      if (path.length === 2 && method === "GET") return out(readSuggestions(userId, id));
      if (path.length === 2 && method === "POST") {
        const result = await generateSuggestions(userId, id, req.signal, undefined, tokenVersion);
        requireBrainSession(userId, tokenVersion);
        return out(result);
      }
      if (path.length === 4 && path[2] === "cards" && method === "POST") {
        const { action } = await readBody();
        return out(decideSuggestion(userId, id, path[3], action));
      }
      if (path.length === 4 && (path[2] === "todos" || path[2] === "notifications") && method === "GET") {
        return out(readSuggestionTodo(userId, id, path[3]));
      }
    } catch (error) {
      if (!(error instanceof ServiceError) || error.status !== 404) throw error;
    }
    return out({ error: "Not found" }, 404);
  }
  if (resource === "ask" && path.length === 1 && method === "POST") {
    const { question } = await readBody();
    if (typeof question !== "string" || !question.trim() || question.length > 1000) {
      return out({ error: "Invalid question" }, 400);
    }
    const result = await ask(userId, question.trim(), req.signal, undefined, tokenVersion);
    requireBrainSession(userId, tokenVersion);
    return out(result);
  }
  if (resource === "citation" && path.length === 3 && method === "GET") {
    const seq = Number(path[2]);
    const ref = { roomId: id, seq };
    const readable = Number.isSafeInteger(seq) && seq > 0 && readSnapshot(() =>
      canReadSources(userId, [ref]) && resolveSource(ref));
    return readable ? out({ room_id: id, seq, text: maskOriginal(readable.text) }) : out({ error: "No such entry or source", code: "not_found" }, 404);
  }
  if (resource === "map" || resource === "graph") {
    const missing = () => out({ error: "No such entry or source", code: "not_found" }, 404);
    if (method !== "GET" || path.length !== 2) return missing();
    const query = new URL(req.url).searchParams;
    const page = Number(query.get("page") ?? 0);
    const ringPage = Number(query.get("ringPage") ?? 0);
    const materialPage = Number(query.get("materialPage") ?? 0);
    if (![page, ringPage, materialPage].every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000)) {
      return out({ error: "Invalid page" }, 400);
    }
    const center = query.get("center") ?? "";
    const target = query.get("target") ?? "";
    const relations = () => projectAliases(readAuthorizedMap(userId));
    if (resource === "map" && id === "summary") return out(mapSummary(relations(), page));
    if (resource === "map" && id === "matrix") return out(matrix(relations(), page, materialPage));
    if (resource === "map" && id === "evidence") {
      const result = matrixEvidence(relations(), center, target, page);
      return result ? out(result) : missing();
    }
    if (resource === "graph" && id === "radial") {
      const result = radial(relations(), center, ringPage);
      return result ? out(result) : missing();
    }
    if (resource === "graph" && id === "evidence") {
      const result = radialEvidence(relations(), center, target, ringPage, page);
      return result ? out(result) : missing();
    }
    return missing();
  }
  if (resource === "entries") {
    if (path.length === 1 && method === "GET") return out({ entries: listEntries(userId) });
    if (path.length === 1 && method === "POST") {
      const input = await readBody();
      return out({ entry: createEntry(userId, input) }, 201);
    }
    if (path.length === 2 && method === "GET") return out({ entry: getEntry(userId, id) });
    if (path.length === 2 && method === "PATCH") {
      const input = await readBody();
      return out({ entry: changeEntry(userId, id, input) });
    }
  }
  if (resource === "sources" && path.length === 2 && method === "GET") {
    const raw = new URL(req.url).searchParams.get("before");
    const before = raw === null ? Number.MAX_SAFE_INTEGER : Number(raw);
    if (!Number.isSafeInteger(before) || before < 1) return out({ error: "Invalid message sequence" }, 400);
    const sources = readSnapshot(() => recentSources(userId, id, before));
    return sources ? out({ sources }) : out({ error: "No such entry or source", code: "not_found" }, 404);
  }
  if (resource === "rules" && path.length === 2 && method === "GET") {
    const query = new URL(req.url).searchParams;
    const now = Date.now();
    const effectiveOn = query.has("effectiveOn") ? Date.parse(query.get("effectiveOn")!) : now;
    const knownAt = query.has("knownAt") ? Date.parse(query.get("knownAt")!) : now;
    if (!Number.isFinite(effectiveOn) || !Number.isFinite(knownAt)) return out({ error: "Invalid date" }, 400);
    return out({ entry: getRuleAsOf(userId, id, effectiveOn, knownAt) });
  }
  return out({ error: "Not implemented" }, 501);
}
