"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useEffect, useRef, useState } from "react";
import type { SuggestionCard, SuggestionPanel } from "../../brain/suggestions/service";
import { sourceKey } from "../../knowledge/source-key";
import { api, Dialog } from "../kit";
import { openRoomAt } from "../store";

export function SuggestionCards({ roomId, english, onClose }: { roomId: string; english: boolean; onClose: () => void }) {
  const t = (en: string, zh: string) => english ? en : zh;
  const [panel, setPanel] = useState<SuggestionPanel>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const base = `brain/suggestions/${encodeURIComponent(roomId)}`;

  useEffect(() => {
    async function refresh() {
      if (request.current || document.visibilityState !== "visible") return;
      const controller = new AbortController();
      request.current = controller;
      try {
        const result = await api<SuggestionPanel>(base, "GET", undefined, controller.signal);
        if (!controller.signal.aborted) setPanel(result.ok ? result.data : undefined);
      } catch {
        if (!controller.signal.aborted) setPanel(undefined);
      } finally {
        if (request.current === controller) request.current = null;
      }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      request.current?.abort();
      request.current = null;
    };
  }, [base]);

  async function act(card?: SuggestionCard, action?: "adopt" | "dismiss") {
    if (busy) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setFailed(false);
    try {
      if (card) {
        const decision = await api(`${base}/cards/${card.id}`, "POST", { action }, signal);
        signal.throwIfAborted();
        if (!decision.ok) setFailed(true);
      }
      const result = await api<SuggestionPanel>(base, card ? "GET" : "POST", undefined, signal);
      signal.throwIfAborted();
      setPanel(result.ok ? result.data : undefined);
      if (!result.ok) setFailed(true);
    } catch {
      if (!signal.aborted) { setPanel(undefined); setFailed(true); }
    } finally {
      if (request.current === controller) request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function openSource(card: SuggestionCard, roomId: string, seq: number) {
    if (busy) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const result = await api<SuggestionPanel>(base, "GET", undefined, controller.signal);
      controller.signal.throwIfAborted();
      setPanel(result.ok ? result.data : undefined);
      if (result.ok && result.data.cards.some((item) => item.id === card.id)) {
        openRoomAt(roomId, seq);
        onClose();
      }
    } catch {
      if (!controller.signal.aborted) setPanel(undefined);
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <Dialog size="md" title={t("Private brain suggestions", "私人大腦建議")} onClose={onClose}>
    <button type="button" className="tgx-btn primary" disabled={busy} onClick={() => void act()}>
      {busy ? t("Working…", "處理中…") : t("Generate suggestions", "產生建議")}
    </button>
    {failed && <p role="alert" className="tgx-err">{t("The request could not be completed.", "目前無法完成這項操作。")}</p>}
    {panel && panel.cards.length === 0 && <p className="tgx-muted">{t("No suggestions", "目前沒有建議")}</p>}
    {panel?.todos.length ? <section aria-label={t("Brain to-dos", "大腦待辦")}>
      <h3>{t("Brain to-dos", "大腦待辦")}</h3>
      <ul>{panel.todos.map(({ id, card }) => <li key={id}><a href={`#suggestion-${card.id}`}>{card.subject}</a></li>)}</ul>
    </section> : null}
    {panel?.cards.map((card) => <article id={`suggestion-${card.id}`} key={card.id} style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
      <strong>{card.subject}</strong>
      <p>{card.kind === "brain" ? t("Document this recurring question.", "把這個重複提問整理成知識條目。") :
        t("Find more evidence in this room for this entry.", "為這則條目補充本房間的原話證據。")}</p>
      <ul>{card.sources.map(({ roomId, seq, excerpt }) => <li key={sourceKey(roomId, seq)}>
        <button type="button" className="tgx-btn" disabled={busy} onClick={() => void openSource(card, roomId, seq)}>
          {t("Source", "原話")} #{seq}
        </button>{" "}{excerpt}
      </li>)}</ul>
      {card.state === "pending" ? <div style={{ display: "flex", gap: 8 }}>
        <button type="button" className="tgx-btn primary" disabled={busy} onClick={() => void act(card, "adopt")}>{t("Adopt", "採用")}</button>
        <button type="button" className="tgx-btn" disabled={busy} onClick={() => void act(card, "dismiss")}>{t("Dismiss", "不用")}</button>
      </div> : <span role="status">{card.state === "adopted" ? t("To-do created", "已建大腦待辦") : t("Dismissed", "已記不用")}</span>}
    </article>)}
  </Dialog>;
}
