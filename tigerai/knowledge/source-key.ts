// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
export type SourceKey = string & { readonly __brand: "SourceKey" };

export function sourceKey(roomId: string, seq: number): SourceKey {
  return `${roomId}\u0000${seq}` as SourceKey;
}
