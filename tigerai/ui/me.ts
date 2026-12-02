"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
// Current account and capabilities shared by every slot.
import { useSyncExternalStore } from "react";

export type TgMe = { id: string; name: string; email: string; role: "admin" | "member"; mustChangePassword: boolean; isHead?: boolean; canUserLog?: boolean; homeDir?: string | null; /** how many of their own model connections are usable now */ personalModels?: number; isVendor?: boolean; canUseBrain?: boolean; idleMinutes?: number };
export type MeState = { status: "loading" | "off" | "on"; me: TgMe | null };

let state: MeState = { status: "loading", me: null };
let started = false;
let meRequest: AbortController | undefined;
let brainRequests = new AbortController();
const listeners = new Set<() => void>();
function set(next: MeState) {
  if (!next.me?.canUseBrain || next.me.id !== state.me?.id || next.me.role !== state.me.role) {
    brainRequests.abort();
    brainRequests = new AbortController();
  }
  state = next;
  listeners.forEach((l) => l());
}
const refreshOnFocus = () => loadMe(true);

export function brainRequestSignal(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, brainRequests.signal]) : brainRequests.signal;
}

function invalidateBrain(): void {
  if (state.me?.canUseBrain) set({ ...state, me: { ...state.me, canUseBrain: false } });
  else {
    brainRequests.abort();
    brainRequests = new AbortController();
  }
  loadMe(true);
}

export async function fetchBrain(path: string, init: RequestInit): Promise<Response> {
  const response = await fetch(path, init);
  init.signal?.throwIfAborted();
  if ([401, 403, 404].includes(response.status)) {
    invalidateBrain();
    await response.body?.cancel().catch(() => {});
    throw new DOMException("Brain access changed", "AbortError");
  }
  return response;
}

export function loadMe(force = false): void {
  if (typeof window === "undefined" || (started && !force)) return;
  started = true;
  meRequest?.abort();
  const controller = new AbortController();
  meRequest = controller;
  void fetch("/api/tg/me", { cache: "no-store", signal: controller.signal })
    .then(async (r) => {
      const me = r.ok ? await r.json() as TgMe : null;
      if (!controller.signal.aborted) set(me ? { status: "on", me } : { status: "off", me: null });
    })
    .catch(() => { if (!controller.signal.aborted) set({ status: "off", me: null }); });
}
export function getMeState(): MeState { return state; }
const SERVER: MeState = { status: "loading", me: null };
let subscribers = 0;
let removeFocusListener: (() => void) | undefined;

export function subscribeMe(listener: () => void): () => void {
  listeners.add(listener);
  subscribers++;
  if (subscribers === 1 && typeof window !== "undefined" &&
      typeof window.addEventListener === "function" && typeof window.removeEventListener === "function") {
    const browser = window;
    browser.addEventListener("focus", refreshOnFocus);
    removeFocusListener = () => browser.removeEventListener("focus", refreshOnFocus);
  }
  loadMe();

  return () => {
    listeners.delete(listener);
    subscribers--;
    if (subscribers === 0) {
      removeFocusListener?.();
      removeFocusListener = undefined;
    }
  };
}

export function useMe(): MeState {
  return useSyncExternalStore(subscribeMe, getMeState, () => SERVER);
}

/** Resolves once /api/tg/me has answered (signed in or not). */
export function meReady(): Promise<MeState> {
  loadMe();
  if (state.status !== "loading") return Promise.resolve(state);
  return new Promise((resolve) => { const l = () => { if (state.status !== "loading") { listeners.delete(l); resolve(state); } }; listeners.add(l); });
}
