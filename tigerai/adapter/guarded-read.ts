// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, resolveSessionPath } from "../../lib/session-reader";
import { getRpcSession, startRpcSession } from "../../lib/rpc-manager";
import { createAgentEventStream } from "../../lib/agent-event-stream";
import { isValidLivenessHolder } from "../../lib/session-liveness";
import { describeStreamClient } from "../../lib/stream-client";
import { canonicalSdkPath, missing, within } from "../rooms/session-inventory";
import { resolveExistingPath } from "../../lib/paths";
import { identityOf } from "./index";
import { canAccessSession } from "../rooms/ownership";
import { protectedStreams, searchGeneration, withinSearchGeneration } from "./session-boundary";

const unavailable = () => Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });

export function guardStream(response: Response, id: string, allowed: () => boolean): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const closers = protectedStreams.get(id) ?? new Set<() => void>();
  protectedStreams.set(id, closers);
  let closed = false;
  function detach() {
    closed = true;
    closers.delete(revoke);
    if (!closers.size) protectedStreams.delete(id);
  }
  let output: ReadableStreamDefaultController<Uint8Array>;
  function revoke() {
    if (closed) return;
    detach();
    output.error(new Error("Session access revoked"));
    void reader.cancel().catch(() => undefined);
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) { output = controller; closers.add(revoke); },
    async pull(controller) {
      try {
        if (!allowed()) return revoke();
        const chunk = await reader.read();
        if (closed) return;
        if (!allowed()) return revoke();
        if (chunk.done) {
          detach();
          controller.close();
        } else controller.enqueue(chunk.value);
      } catch { revoke(); }
    },
    async cancel() {
      if (closed) return;
      detach();
      await reader.cancel();
    },
  }, { highWaterMark: 0 });
  return new Response(body, response);
}

export async function readWhileAuthorized(allowed: () => boolean, read: () => Promise<Response>): Promise<Response> {
  if (!allowed()) return unavailable();
  const response = await read();
  if (allowed()) return response;
  void response.body?.cancel().catch(() => undefined);
  return unavailable();
}

async function guardedEvents(req: Request, id: string, allowed: () => boolean): Promise<Response> {
  if (!allowed()) return unavailable();
  if (req.signal.aborted) return new Response(null, { status: 204 });
  const running = getRpcSession(id);
  let session;
  if (running?.isAlive()) session = Promise.resolve(running);
  else {
    const path = await resolveSessionPath(id);
    if (!path || !allowed()) return unavailable();
    if (req.signal.aborted) return new Response(null, { status: 204 });
    session = startRpcSession(id, path, undefined).then(({ session }) => session);
  }
  const holderParam = new URL(req.url).searchParams.get("holder");
  const holder = isValidLivenessHolder(holderParam) ? holderParam : null;
  return new Response(createAgentEventStream(req, id, session, { holder, ...describeStreamClient(req.headers) }), {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function guardedSearch(read: () => Promise<Response>): Promise<Response> {
  const generation = searchGeneration();
  const response = await withinSearchGeneration(generation, read);
  if (generation === searchGeneration()) return response;
  void response.body?.cancel().catch(() => undefined);
  return Response.json({ results: [], truncated: true }, { headers: { "Cache-Control": "no-store" } });
}

export async function guardedRead(req: Request, parts: string[]): Promise<Response> {
  const [family, id, action, entryId, entryAction] = parts;
  const identity = () => {
    const who = identityOf(req, true);
    return who && who.expiresAt > Date.now() ? who : null;
  };
  const allowed = () => {
    const who = identity();
    return !!who && canAccessSession({ id: who.userId, role: who.role }, id);
  };
  if (family === "sessions" && id === "search" && parts.length === 2) {
    return guardedSearch(async () => {
      if (!identity()) return unavailable();
      const { GET } = await import("../../app/api/sessions/search/route");
      const response = await GET(req);
      if (!identity()) return unavailable();
      if (!response.ok) return response;
      const result = await response.json() as { results: { session: { id: string } }[]; truncated: boolean };
      const who = identity();
      if (!who) return unavailable();
      const actor = { id: who.userId, role: who.role };
      const filtered = Response.json({ ...result, results: result.results.filter(({ session }) => canAccessSession(actor, session.id)) }, response);
      return req.method === "HEAD" ? new Response(null, filtered) : filtered;
    });
  }
  if (!id || !allowed()) return unavailable();
  if (family !== "subagents") {
    const path = await resolveSessionPath(id);
    const wrapper = getRpcSession(id);
    const livePath = wrapper?.isAlive() ? wrapper.sessionFile : undefined;
    const root = resolveExistingPath(join(getAgentDir(), "sessions"));
    try {
      if (path && path !== livePath) canonicalSdkPath(path, root);
      if (livePath) {
        try {
          canonicalSdkPath(livePath, root);
        } catch (error) {
          // A fresh wrapper reserves its SDK filename before the first JSONL write.
          // A dangling link is still an entry and must pass the existing-file check.
          if (!missing(error) || lstatSync(livePath, { throwIfNoEntry: false })
            || !within(realpathSync(dirname(livePath)), root)) return unavailable();
        }
      }
    } catch { return unavailable(); }
  }
  if (family === "agent" && action === "events" && parts.length === 3) {
    const response = await readWhileAuthorized(allowed, () => guardedEvents(req, id, allowed));
    if (!allowed() || req.method === "HEAD") {
      void response.body?.cancel().catch(() => undefined);
      return allowed() ? new Response(null, response) : unavailable();
    }
    return response.ok && response.body ? guardStream(response, id, allowed) : response;
  }
  const route = family === "agent"
    ? action === "bash-output" ? await import("../../app/api/agent/[id]/bash-output/route")
      : !action ? await import("../../app/api/agent/[id]/route") : null
    : family === "sessions"
      ? action === "export" ? await import("../../app/api/sessions/[id]/export/route")
        : action === "context" ? await import("../../app/api/sessions/[id]/context/route")
        : action === "state" ? await import("../../app/api/sessions/[id]/state/route")
        : !action ? await import("../../app/api/sessions/[id]/route") : null
      : family === "subagents" && parts.length === 2 && identity()?.role === "admin"
        ? await import("../../app/api/subagents/[id]/route") : null;
  const entryRoute = family === "sessions" && action === "entries" && parts.length === 5
    ? entryAction === "thinking" ? await import("../../app/api/sessions/[id]/entries/[entryId]/thinking/route")
      : entryAction === "tool-result-image" ? await import("../../app/api/sessions/[id]/entries/[entryId]/tool-result-image/route") : null
    : null;
  const response = await readWhileAuthorized(allowed, () => entryRoute
    ? entryRoute.GET(req, { params: Promise.resolve({ id, entryId }) })
    : route && parts.length <= 3 ? route.GET(req, { params: Promise.resolve({ id }) }) : Promise.resolve(unavailable()));
  if (!allowed() || req.method === "HEAD") {
    void response.body?.cancel().catch(() => undefined);
    return allowed() ? new Response(null, response) : unavailable();
  }
  return response;
}
