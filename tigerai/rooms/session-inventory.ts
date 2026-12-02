// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { closeSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { getAgentDir, readSessionHeader } from "../../lib/session-reader";
import { resolveExistingPath } from "../../lib/paths";
import { inTransaction } from "../db/store";
import { recordSessionParent } from "./ownership";

export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function identity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function canonicalSdkPath(path: string, root: string): string {
  // As in session-reader, resolve existing components before checking containment.
  const canonical = resolveExistingPath(path);
  if (canonical !== realpathSync(path) || !within(canonical, root)) throw new Error("Unverifiable SDK path");
  return canonical;
}

function recordedParent(path: string): string | undefined {
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(256 * 1024);
    const text = bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
    for (const line of text.slice(0, text.lastIndexOf("\n")).split("\n").slice(1, 256)) {
      if (!line.includes("pi-web:subagent") && !line.includes("pi-web:side")) continue;
      const entry = JSON.parse(line);
      if (entry.type === "custom" && ["pi-web:subagent", "pi-web:side"].includes(entry.customType)
          && typeof entry.data?.parentSessionId === "string") return entry.data.parentSessionId;
    }
  } finally { closeSync(fd); }
}

export function headerIdentity(path: string): string {
  return createHash("sha256").update(JSON.stringify(readSessionHeader(path))).digest("hex");
}

export type SessionFile = {
  path: string; identity: string; header: string; id: string; cwd: string;
  parentPath?: string; parentId?: string; unverifiedParent?: boolean; aliases: { path: string; identity: string }[];
};

export function scanSdkSessions() {
  const location = join(getAgentDir(), "sessions");
  let root: string;
  try { root = realpathSync(location); } catch (error) {
    if (missing(error)) {
      let broken = true;
      try { lstatSync(location); } catch (statError) { if (missing(statError)) broken = false; else throw statError; }
      return { root: resolveExistingPath(location), files: [] as SessionFile[], unsafe: broken };
    }
    throw error;
  }
  const files = new Map<string, SessionFile>();
  const links = new Map<string, string>();
  const visited = new Set<string>();
  let unsafe = false;
  function walk(dir: string) {
    if (canonicalSdkPath(dir, root) !== dir) throw new Error("SDK directory changed");
    if (visited.has(dir)) return;
    visited.add(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      try {
        if (entry.isSymbolicLink()) {
          const target = canonicalSdkPath(path, root);
          if (statSync(target).isDirectory()) walk(target);
          else if (entry.name.endsWith(".jsonl")) links.set(path, target);
        } else if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) read(path);
      } catch { unsafe = true; }
    }
  }
  function read(path: string) {
    if (canonicalSdkPath(path, root) !== path || !lstatSync(path).isFile()) throw new Error("SDK session path changed");
    if (files.has(path)) return;
    const header = readSessionHeader(path);
    if (!header || typeof header.id !== "string" || !header.id || typeof header.cwd !== "string") {
      unsafe = true;
      return;
    }
    files.set(path, { path, id: header.id, cwd: header.cwd, parentPath: header.parentSession,
      parentId: recordedParent(path), identity: identity(path), header: headerIdentity(path), aliases: [] });
  }
  walk(root);
  for (const [path, target] of links) {
    try {
      read(target);
      files.get(target)?.aliases.push({ path, identity: identity(path) });
    } catch { unsafe = true; }
  }
  for (const file of files.values()) {
    if (!file.parentPath) continue;
    const parentPath = resolveExistingPath(isAbsolute(file.parentPath) ? file.parentPath : join(dirname(file.path), file.parentPath));
    const parent = within(parentPath, root) ? files.get(parentPath) : undefined;
    if (parent && (!file.parentId || file.parentId === parent.id)) file.parentId = parent.id;
    else if (parent) file.unverifiedParent = true;
  }
  return { root, files: [...files.values()], unsafe };
}

export function persistInventory(files: readonly SessionFile[]) {
  for (const file of files) if (!file.unverifiedParent && file.parentId && file.parentId !== file.id) {
    recordSessionParent(file.id, file.parentId);
  }
}

export function migrateRoomSessions(): void {
  const { files } = scanSdkSessions();
  inTransaction(() => persistInventory(files));
}
