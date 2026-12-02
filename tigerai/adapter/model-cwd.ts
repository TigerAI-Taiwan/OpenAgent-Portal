// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { allowFileRoot } from "../../lib/allowed-roots";
import { tgEnabled, workspaceRoot } from "../config";
import { ensurePersonalDir } from "../workspace";

export const MODEL_DEFAULT_CWD_HEADER = "x-tg-model-default-cwd";

export function allowPersonalModelCwd(userId: string): string | undefined {
  const cwd = ensurePersonalDir(userId);
  if (realpathSync(cwd) !== join(realpathSync(join(workspaceRoot(), "users")), basename(cwd))) return;
  allowFileRoot(cwd);
  return cwd;
}

export async function applyDefaultModelCwd(req: Request, url: URL): Promise<Response | undefined> {
  if (!tgEnabled() || req.headers.get(MODEL_DEFAULT_CWD_HEADER) !== "1") return;
  // This marker is stripped from incoming requests and set by H02 only for a missing cwd.
  // Register in the model handler's runtime before its allowed-roots check.
  const { identityOf } = await import("./index");
  const who = identityOf(req, true);
  const cwd = who && who.expiresAt > Date.now() ? allowPersonalModelCwd(who.userId) : undefined;
  if (!cwd) return Response.json({ error: "Access denied" }, { status: 403 });
  url.searchParams.set("cwd", cwd);
}
