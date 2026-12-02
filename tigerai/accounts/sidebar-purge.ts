// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { getAgentDir } from "../../lib/session-reader";
import { normalizeSessionUiState } from "../../lib/session-ui-state-shared";
import { resolveExistingPath } from "../../lib/paths";
import { writePrivateFileAtomicSync } from "../../lib/atomic-file";
import { getDb } from "../db/store";

export function sidebarScrubber(folder: string, identifiers: string[], ids: Set<string>) {
  const canonical = resolveExistingPath(folder);
  const terms = identifiers.filter(Boolean).map((value) => value.normalize("NFKC").toLowerCase());
  const identifying = (value: string) => {
    const normalized = value.normalize("NFKC").toLowerCase();
    if (terms.some((term) => normalized.includes(term))) return true;
    if (!isAbsolute(value)) return false;
    const path = relative(canonical, resolveExistingPath(value));
    return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
  };
  return (raw: string, revision?: number) => {
    const state = normalizeSessionUiState(JSON.parse(raw));
    if (!state) throw new Error("Unreadable sidebar state");
    let changed = false;
    for (const id of ids) {
      if (Object.hasOwn(state.sessions, id)) { delete state.sessions[id]; changed = true; }
      if (state.readAt && Object.hasOwn(state.readAt, id)) { delete state.readAt[id]; changed = true; }
    }
    const keys = new Set([
      ...Object.keys(state.projects), ...Object.keys(state.projectNames ?? {}), ...state.projectOrder ?? [],
    ]);
    for (const key of keys) {
      if (identifying(key) || (state.projects[key] && identifying(state.projects[key].root))) {
        delete state.projects[key];
        if (state.projectNames) delete state.projectNames[key];
        state.projectOrder = state.projectOrder?.filter((value) => value !== key);
        changed = true;
      } else if (state.projectNames && identifying(state.projectNames[key] ?? "")) {
        delete state.projectNames[key];
        changed = true;
      }
    }
    if (!changed) return null;
    state.revision = Math.max(state.revision, revision ?? 0) + 1;
    return state;
  };
}

export function scrubAccountSidebars(userId: string, scrub: ReturnType<typeof sidebarScrubber>): void {
  const db = getDb();
  const rows = db.prepare("SELECT user_id,revision,state FROM account_sidebar_state WHERE user_id<>?").all(userId) as { user_id: string; revision: number; state: string }[];
  const save = db.prepare("UPDATE account_sidebar_state SET revision=?,state=? WHERE user_id=?");
  for (const row of rows) {
    const state = scrub(row.state, row.revision);
    if (state) save.run(state.revision, JSON.stringify(state), row.user_id);
  }
}

export function scrubLegacySidebar(scrub: ReturnType<typeof sidebarScrubber>): void {
  const root = getAgentDir();
  let entries: string[];
  try { entries = readdirSync(root); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const file = "pi-web-session-state.json";
  for (const entry of entries) {
    if (entry !== file && !entry.startsWith(`${file}.corrupt-`)) continue;
    const path = join(root, entry);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (entry !== file && stat.isFile())) {
      unlinkSync(path);
      continue;
    }
    if (!stat.isFile()) throw new Error("Unexpected legacy sidebar path");
    const state = scrub(readFileSync(path, "utf8"));
    if (state) writePrivateFileAtomicSync(path, JSON.stringify(state));
  }
}
