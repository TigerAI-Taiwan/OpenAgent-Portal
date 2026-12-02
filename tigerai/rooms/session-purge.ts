// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { closeSync, constants, lstatSync, openSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { abortSubagent, getRpcSession } from "../../lib/rpc-manager";
import { getAgentDir, invalidateSessionListCache, invalidateSessionManagerCache, invalidateSessionPathCache } from "../../lib/session-reader";
import { canonicalSdkPath, headerIdentity, identity, missing, scanSdkSessions, within } from "./session-inventory";
import { readRoomManifest, roomSessionIds } from "./session-manifest";

export async function purgeRoomSessions(roomId: string): Promise<void> {
  const ids = roomSessionIds(roomId);
  const manifest = readRoomManifest(roomId);
  for (const id of ids) {
    const start = await globalThis.__piStartLocks?.get(id)?.catch(() => undefined);
    // Cleanup owns the registry lookup after public wrapper access is fenced.
    const wrapper = start?.session ?? globalThis.__piSessions?.get(id) ?? getRpcSession(id);
    await abortSubagent(id);
    if (wrapper?.isRunning()) await wrapper.send({ type: "abort" });
    await wrapper?.shutdown();
    if (wrapper?.waitUntilDisposed && !await wrapper.waitUntilDisposed(15_000)) {
      throw new Error("Session wrapper is still shutting down");
    }
  }

  const current = scanSdkSessions();
  let unsafe = manifest.unsafe || current.unsafe;
  if (current.root !== manifest.root) throw new Error("SDK session root changed");
  const currentById = Map.groupBy(current.files, ({ id }) => id);
  const saved = new Map(manifest.files.map((file) => [file.path, file]));
  const savedAliases = new Set(manifest.files.flatMap((file) => file.aliases.map(({ path }) => path)));
  for (const file of current.files) {
    if ((ids.has(file.id) || (file.parentId && ids.has(file.parentId)))
        && (!saved.has(file.path) || file.aliases.some(({ path }) => !savedAliases.has(path)))) unsafe = true;
  }

  function exists(path: string): boolean {
    try { lstatSync(path); return true; } catch (error) { if (missing(error)) return false; throw error; }
  }
  if (manifest.unverified.some(exists)) unsafe = true;

  function targetMatches(path: string, file: typeof manifest.files[number]): boolean {
    return canonicalSdkPath(path, manifest.root) === file.path
      && identity(file.path) === file.identity && headerIdentity(file.path) === file.header;
  }

  function unlinkVerified(path: string, expected: string): void {
    const parent = dirname(path);
    if (canonicalSdkPath(parent, manifest.root) !== parent) throw new Error("SDK parent changed");
    if (process.platform !== "linux") {
      if (identity(path) !== expected) throw new Error("SDK entry changed");
      unlinkSync(path);
      return;
    }
    // Pin the directory so a replacement symlink cannot redirect the unlink.
    const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const handle = `/proc/self/fd/${fd}`;
      const entry = join(handle, basename(path));
      if (realpathSync(handle) !== parent || identity(entry) !== expected) throw new Error("SDK entry changed");
      unlinkSync(entry);
    } finally { closeSync(fd); }
  }

  for (const file of manifest.files) {
    try {
      if (!exists(file.path) && !file.aliases.some(({ path }) => exists(path))) continue;
      if (currentById.get(file.id)?.length !== 1 || !targetMatches(file.path, file)) {
        unsafe = true;
        continue;
      }
      const aliases = file.aliases.filter(({ path }) => exists(path));
      if (aliases.some(({ path, identity: expected }) => canonicalSdkPath(dirname(path), manifest.root) !== dirname(path)
        || !lstatSync(path).isSymbolicLink() || identity(path) !== expected || !targetMatches(path, file))) {
        unsafe = true;
        continue;
      }
      for (const { path, identity: expected } of aliases) {
        if (realpathSync(dirname(path)) !== dirname(path) || identity(path) !== expected || !targetMatches(path, file)) throw new Error("SDK alias changed");
        unlinkVerified(path, expected);
      }
      if (!targetMatches(file.path, file)) throw new Error("SDK session changed");
      unlinkVerified(file.path, file.identity);
    } catch { unsafe = true; }
  }

  try {
    if (!unsafe && exists(manifest.directory)) {
      if (!within(manifest.directory, manifest.workspace) || realpathSync(manifest.directory) !== manifest.directory
          || identity(manifest.directory) !== manifest.directoryIdentity) throw new Error("Channel directory changed");
      rmSync(manifest.directory, { recursive: true, force: true });
    }
    clearTimeout(globalThis.__piWebScanIndexSave?.timer);
    globalThis.__piWebScanIndexSave = undefined;
    rmSync(join(getAgentDir(), "pi-web-session-index.json"), { force: true });
    if (unsafe) throw new Error("Channel session inventory contains unverified paths or ancestry");
  } finally {
    for (const id of ids) invalidateSessionPathCache(id);
    for (const file of manifest.files) for (const path of [file.path, ...file.aliases.map((alias) => alias.path)]) {
      invalidateSessionManagerCache(path);
    }
    globalThis.__piWebScanIndex = undefined;
    globalThis.__piSessionMembership = undefined;
    globalThis.__piSessionListCache = undefined;
    invalidateSessionListCache();
  }
}
