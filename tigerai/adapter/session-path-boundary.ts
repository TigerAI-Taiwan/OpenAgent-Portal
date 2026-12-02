// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { relative } from "node:path";
import { resolveExistingPath } from "../../lib/paths";
import { tgEnabled } from "../config";

export function sessionRelativePath(root: string, candidate: string): string {
  if (!tgEnabled()) return relative(root, candidate);
  // Compare canonical locations while the caller retains the original path.
  return relative(resolveExistingPath(root), resolveExistingPath(candidate));
}
