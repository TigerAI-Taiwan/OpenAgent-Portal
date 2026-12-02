// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { isAbsolute } from "node:path";
import { getDb, inTransaction } from "../db/store";
import { identityOf, type Identity } from "./index";
import { canAccessSession, roomBinding } from "../rooms/ownership";
import { isBrainSessionId } from "../brain/session";
import { ensurePersonalDir, isRoomCwd, memberCwdAllowed } from "../workspace";
import { workspaceLabels } from "./labels";
import { projectIdentityKey } from "../../lib/project-identity";
import { applySessionUiStateRequest, emptySessionUiState, MAX_PROJECT_NAMES, normalizeSessionUiState, PROJECT_NAMES_MAX_BYTES, parseSessionUiStateRequest, storedProjectName, type SessionUiState, type SessionUiStateErrorResponse, type SessionUiStateRequest } from "../../lib/session-ui-state-shared";
import { hasJsonContentType, isApiRequestAllowed } from "../../lib/request-security";

function storedState(userId: string): SessionUiState {
  // The old shared file recorded no authorship, even for owned sessions.
  const row = getDb().prepare("SELECT state FROM account_sidebar_state WHERE user_id=?").get(userId) as { state: string } | undefined;
  return row ? normalizeSessionUiState(JSON.parse(row.state)) ?? emptySessionUiState() : emptySessionUiState();
}

export function sidebarRevision(req: Request): number | null {
  const who = identityOf(req, true);
  if (!who) return null;
  const row = getDb().prepare("SELECT revision FROM account_sidebar_state WHERE user_id=?").get(who.userId) as { revision: number } | undefined;
  return row?.revision ?? 0;
}

function sessionAllowed(who: Identity, id: string): boolean {
  return !isBrainSessionId(id) && roomBinding(id) === null && canAccessSession({ id: who.userId, role: who.role }, id);
}

function projectAllowed(who: Identity, key: string, root = key): boolean {
  return isAbsolute(root) && !root.includes("\0") && !root.split(/[\\/]/).includes("..")
    && projectIdentityKey(root) === key && !isRoomCwd(root)
    && (who.role === "admin" || memberCwdAllowed({ id: who.userId }, root));
}

const headers = { "Cache-Control": "no-store" };

function refusal(status: number, reason: SessionUiStateErrorResponse["reason"], error: string): Response {
  return Response.json({ reason, error }, { status, headers });
}

function changeState(who: Identity, request: SessionUiStateRequest): SessionUiState | Response {
  const ids = "ids" in request ? request.ids : request.action === "restore" ? request.entries.map(({ id }) => id) : [];
  const keys = request.action === "move-project" ? [request.projectKey, request.anchorKey, ...request.add]
    : request.action === "add-projects" ? request.keys
      : request.action === "rename-project" ? [request.projectKey] : [];
  if (!ids.every((id) => sessionAllowed(who, id)) || !keys.every((key) => projectAllowed(who, key))
    || (request.action === "pin-project" && !projectAllowed(who, request.projectKey, request.root))) {
    return refusal(403, "request-denied", "Session or project is unavailable");
  }

  const previous = storedState(who.userId);
  const { state, changed } = applySessionUiStateRequest(previous, request, Date.now());
  if (request.action === "rename-project" && request.name !== null && storedProjectName(state, request.projectKey) !== request.name) {
    return refusal(409, "full", `No room for another project name (at most ${MAX_PROJECT_NAMES}, ${PROJECT_NAMES_MAX_BYTES / 1024} KiB in all)`);
  }
  if (changed) {
    state.revision = previous.revision + 1;
    getDb().prepare(`INSERT INTO account_sidebar_state (user_id,revision,state) VALUES (?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,state=excluded.state`)
      .run(who.userId, state.revision, JSON.stringify(state));
  }
  return state;
}

export async function sidebarState(req: Request): Promise<Response> {
  if (!isApiRequestAllowed(req)) return refusal(403, "request-denied", "Access denied");
  let request: SessionUiStateRequest | undefined;
  if (req.method === "POST") {
    if (!hasJsonContentType(req)) return refusal(415, "content-type", "Content-Type must be application/json");
    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return refusal(400, "invalid-request", "Expected a JSON object");
    const parsed = parseSessionUiStateRequest(body);
    if (!parsed.ok) return refusal(400, "invalid-request", parsed.error);
    request = parsed.request;
  }
  return request ? inTransaction(() => sidebarResponse(req, request)) : sidebarResponse(req);
}

function sidebarResponse(req: Request, request?: SessionUiStateRequest): Response {
  const who = identityOf(req, true);
  if (!who) return refusal(403, "request-denied", "Access denied");
  const own = ensurePersonalDir(who.userId);
  const state = request ? changeState(who, request) : storedState(who.userId);
  if (state instanceof Response) return state;
  const filterSessions = <T>(items: Record<string, T> | undefined) =>
    Object.fromEntries(Object.entries(items ?? {}).filter(([id]) => sessionAllowed(who, id)));
  const ownKey = projectIdentityKey(own);
  const projects = Object.fromEntries(Object.entries(state.projects).filter(([key, { root }]) => projectAllowed(who, key, root)));
  projects[ownKey] ??= { root: own, pinnedAt: 1 };
  const labels = Object.fromEntries(Object.entries(workspaceLabels({ id: who.userId, role: who.role }))
    .map(([root, name]) => [projectIdentityKey(root), name]));
  const projectNames = Object.fromEntries(Object.entries({ ...labels, ...state.projectNames }).filter(([key]) => projectAllowed(who, key)));
  return Response.json({ state: {
    ...state, projects, projectNames,
    projectOrder: state.projectOrder?.filter((key) => projectAllowed(who, key)),
    sessions: filterSessions(state.sessions), readAt: filterSessions(state.readAt),
  } }, { headers });
}
