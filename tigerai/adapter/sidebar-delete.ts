// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isBrainSessionId } from "../brain/session";
import { roomSessionWriteAllowed } from "../rooms/ownership";
import { ROOM_SESSION_MESSAGE } from "../rooms/room-guard";
import { deleteSessions, MAX_SESSION_DELETE_IDS } from "../../lib/session-delete";
import { readSessionHeader } from "../../lib/session-reader";
import { sessionPathKey } from "../../lib/session-path";
import { NO_STORE, noStoreRefusal, readSessionIdsRequest } from "../../lib/session-ids-request";
import { errorMessage } from "../../lib/errors";
import type { SessionInfo } from "../../lib/types";

function requireWritable(ids: Iterable<string>): void {
  for (const id of ids) {
    if (isBrainSessionId(id) || !roomSessionWriteAllowed(id)) {
      throw Object.assign(new Error(ROOM_SESSION_MESSAGE), { status: 403 });
    }
  }
}

export function checkSessionDeletion(
  requested: Iterable<string>, deleted: ReadonlySet<string>, paths: Iterable<string>,
  sessions: readonly SessionInfo[],
): void {
  const requestedIds = new Set([...requested, ...deleted]);
  requireWritable(requestedIds);
  for (const session of sessions) {
    if (!requestedIds.has(session.id)) continue;
    const relation = session.relation;
    const parent = relation?.kind === "fork" ? relation.originSessionId : relation?.parentSessionId;
    if (parent) requireWritable([parent]);
  }
  // Upstream can rewrite a surviving child's header even when the catalogue
  // missed it. Check the same directories and parent paths before any rewrite.
  const targets = [...paths];
  const keys = new Set(targets.map((path) => sessionPathKey(path)));
  for (const dir of new Set(targets.map((path) => dirname(path)))) {
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of files) {
      const path = join(dir, name);
      if (!name.endsWith(".jsonl") || keys.has(sessionPathKey(path))) continue;
      let header;
      try {
        header = readSessionHeader(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (header?.parentSession && keys.has(sessionPathKey(header.parentSession))) requireWritable([header.id]);
    }
  }
}

export async function sidebarDelete(req: Request): Promise<Response> {
  const ids = await readSessionIdsRequest(req, MAX_SESSION_DELETE_IDS);
  if (ids instanceof Response) return ids;
  try {
    requireWritable(ids);
    const result = await deleteSessions(ids, { keepRunning: true });
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    return noStoreRefusal((error as { status?: number })?.status === 403 ? 403 : 500, errorMessage(error));
  }
}
