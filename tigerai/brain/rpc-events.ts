// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { AGENT_EVENT_HEARTBEAT_MS, toClientAgentEvent } from "../../lib/agent-event-wire";
import { getBrainRpcSession } from "./rpc-registry";
import { brainLoginCurrent } from "./authorization";
import { canReadBrainSession } from "./session";

export function brainEventResponse(req: Request, id: string, owner: string, tokenVersion: number, expiresAt: number): Response {
  const session = getBrainRpcSession(id);
  const authorized = () => brainLoginCurrent(owner, tokenVersion, expiresAt) && canReadBrainSession(id, owner);
  if (!session || !authorized()) {
    return Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  if (req.signal.aborted) return new Response(null, { status: 204 });

  let cancel = () => {};
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let dispose = () => {};
      const cleanup = () => {
        if (closed) return false;
        closed = true;
        dispose();
        req.signal.removeEventListener("abort", stop);
        return true;
      };
      const close = (reason?: Error) => {
        if (!cleanup()) return;
        if (reason) controller.error(reason);
        else controller.close();
      };
      const stop = () => close();
      cancel = () => { cleanup(); };
      const enqueue = (event: object) => {
        if (closed) return;
        const bytes = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
        if (bytes.byteLength > 2 * 1024 * 1024 || (controller.desiredSize ?? 0) <= 0) {
          close(new Error("Agent event backlog exceeded"));
          return;
        }
        controller.enqueue(bytes);
      };
      const checkAccess = () => {
        if (closed) return false;
        if (authorized()) return true;
        close(new Error("Conversation unavailable"));
        return false;
      };
      const publish = (event: Parameters<typeof toClientAgentEvent>[0]) => {
        if (!checkAccess()) return;
        if (event.type === "session_shutdown") return close();
        const wire = toClientAgentEvent(event);
        if (wire) enqueue(wire);
        if (event.type === "session_ended") close();
      };

      req.signal.addEventListener("abort", stop, { once: true });
      publish({ type: "connected", sessionId: id, isStreaming: session.isStreaming, pendingExtensionUiIds: [] });
      if (session.streamingMessage) publish({ type: "message_start", message: session.streamingMessage });
      if (closed) return;
      const unsubscribe = session.onEvent(publish);
      if (closed) {
        unsubscribe();
        return;
      }
      const heartbeat = setInterval(() => publish({ type: "heartbeat" }), AGENT_EVENT_HEARTBEAT_MS);
      heartbeat.unref();
      const watch = setInterval(checkAccess, 250);
      watch.unref();
      const expiry = setTimeout(checkAccess, Math.min(2 ** 31 - 1, Math.max(0, expiresAt - Date.now())));
      expiry.unref();
      dispose = () => {
        clearInterval(heartbeat);
        clearInterval(watch);
        clearTimeout(expiry);
        unsubscribe();
      };
    },
    cancel() { cancel(); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 2 * 1024 * 1024 }));

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
