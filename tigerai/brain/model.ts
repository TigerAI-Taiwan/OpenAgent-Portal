// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { createHash } from "node:crypto";
import { brainEnabled } from "../config";
import { activeActor } from "../knowledge/sources";
import { isEmbeddingModel } from "../provider/model-kind";
import { publicClosedFor } from "../provider/personal";
import { connKey, effectiveLimits, primaryConnection } from "../provider/settings";

export type Stage = "expand" | "rerank" | "answer" | "extract" | "fact-cards";
export type BrainModel = (stage: Stage, system: string, input: string, signal: AbortSignal) => Promise<string>;

export function modelTarget(connection = primaryConnection()) {
  return connection && createHash("sha256").update(JSON.stringify([connection.id, connection.baseUrl])).digest("hex");
}

export function ceModel(userId: string, modelId?: string, approvedTarget?: string): BrainModel {
  let selected: string | undefined;
  return async (stage, system, input, signal) => {
    const actor = activeActor(userId);
    const connection = primaryConnection();
    const model = modelId || connection?.defaultModel || process.env.TIGERAI_V1_DEFAULT_MODEL || "tigerai-fast";
    if (!brainEnabled() || !actor || publicClosedFor(actor) || !connection?.baseUrl ||
        (approvedTarget && modelTarget(connection) !== approvedTarget) || isEmbeddingModel(model) || (connection.offered && !connection.offered.includes(model))) throw new Error("Brain model unavailable");
    const target = JSON.stringify([connection.id, connection.baseUrl, model]);
    if (selected !== undefined && selected !== target) throw new Error("Brain model changed");
    selected = target;
    const background = stage === "extract" || stage === "fact-cards";
    const key = connKey(connection.id);
    const limits = effectiveLimits(undefined, connection.overrides?.[model]);
    const response = await fetch(connection.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      redirect: "error",
      signal,
      cache: "no-store",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model, messages: [{ role: "system", content: system }, { role: "user", content: input }],
        ...(background ? { temperature: 0, seed: 90 } : {}),
        max_tokens: Math.min(limits.maxTokens, stage === "answer" || background ? 2000 : 400),
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Brain model failed");
    }
    const choice = (await response.json()).choices?.[0];
    if (choice?.finish_reason !== "stop" || typeof choice.message?.content !== "string") throw new Error("Invalid model response");
    return choice.message.content;
  };
}

declare global { var __tgBrainModelActive: Map<string, number> | undefined; }

export function reserveModelSlot(userId: string): (() => void) | undefined {
  const users = globalThis.__tgBrainModelActive ??= new Map();
  const count = users.get(userId) ?? 0;
  if (count >= 2 || [...users.values()].reduce((total, n) => total + n, 0) >= 4) return;
  users.set(userId, count + 1);
  return () => {
    const remaining = (users.get(userId) ?? 1) - 1;
    if (remaining) users.set(userId, remaining);
    else users.delete(userId);
  };
}

/** Keep the slot until the underlying call settles, even if the caller stops waiting. */
export async function runModel(userId: string, model: BrainModel, stage: Stage, system: string, input: string, parent: AbortSignal, timeout = 12_000) {
  parent.throwIfAborted();
  const release = reserveModelSlot(userId);
  if (!release) return;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)]);
  let onAbort: () => void = () => {};
  const deadline = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const call = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return model(stage, system, input, signal);
  }).catch(() => undefined).finally(release);
  try {
    const result = await Promise.race([call, deadline]);
    parent.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
