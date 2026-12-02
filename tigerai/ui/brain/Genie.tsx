"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Citation, GenieResult } from "../../brain/genie";
import { api } from "../kit";
import { openRoomAt } from "../store";

export function Genie({ english, onOpenSource }: { english: boolean; onOpenSource: () => void }) {
  const t = (en: string, zh: string) => english ? en : zh;
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<GenieResult>();
  const [error, setError] = useState("");
  const [source, setSource] = useState<(Citation & { text: string })>();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>, failed: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      await action(controller.signal);
    } catch {
      if (!controller.signal.aborted) setError(failed);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!question.trim() || request.current) return;
    setResult(undefined);
    setSource(undefined);
    void run(async (signal) => {
      const response = await api<GenieResult>("brain/ask", "POST", { question }, signal);
      signal.throwIfAborted();
      if (!response.ok) throw new Error();
      setResult(response.data);
    }, t("Could not complete the question.", "這次提問未能完成。"));
  }

  function openCitation({ room_id, seq }: Citation, jump = false) {
    setSource(undefined);
    void run(async (signal) => {
      const response = await api<Citation & { text: string }>(`brain/citation/${encodeURIComponent(room_id)}/${seq}`, "GET", undefined, signal);
      signal.throwIfAborted();
      if (!response.ok) {
        setResult(undefined);
        throw new Error();
      }
      if (jump) {
        openRoomAt(room_id, seq);
        onOpenSource();
      } else setSource(response.data);
    }, t("The source is unavailable.", "目前無法開啟這則原話。"));
  }

  return <section>
    <form onSubmit={submit} style={{ display: "grid", gap: 8 }}>
      <label htmlFor="tg-genie-question">{t("Ask a private question", "私下提問")}</label>
      <textarea className="tgx-input" id="tg-genie-question" rows={3} maxLength={1000} value={question}
        onChange={(event) => setQuestion(event.target.value)} />
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" className="tgx-btn primary" disabled={busy || !question.trim()}>{t("Ask", "提問")}</button>
        {busy && <button type="button" className="tgx-btn" onClick={() => {
          request.current?.abort();
          setBusy(false);
        }}>{t("Cancel", "取消")}</button>}
      </div>
    </form>
    {error && <p role="alert">{error}</p>}
    <div aria-live="polite" aria-busy={busy} style={{ overflowWrap: "anywhere" }}>
      {result?.mode === "empty" && <p>{t("No matching records found.", "查不到相關紀錄。")}</p>}
      {result?.mode === "excerpts" && <p>{t("Matching excerpts", "相關原話摘錄")}</p>}
      {result?.parts.some((part) => part.kind !== "excerpt") && <p>{t("Summarized by AI from the original messages. Open the citations to verify.", "由 AI 依原話整理，請點引用核對")}</p>}
      {result?.parts.map((part, index) => <div key={index} style={{ marginBlock: 12 }}>
        {part.kind === "excerpt" && <strong>{t("Matching excerpt", "相關原話摘錄")}</strong>}
        <p style={{ whiteSpace: "pre-wrap" }}>{part.text}</p>
        {part.citations.map((citation) => <button key={citation.seq} type="button" className="tgx-btn"
          disabled={busy} onClick={() => openCitation(citation)}>{t("Source", "原話")} #{citation.seq}</button>)}
      </div>)}
      {source && <section aria-label={t("Cited message", "引用原話")}>
        <blockquote style={{ whiteSpace: "pre-wrap", maxHeight: 240, overflow: "auto" }}>{source.text}</blockquote>
        <button type="button" className="tgx-btn" disabled={busy} onClick={() => openCitation(source, true)}>
          {t("Open in channel", "在頻道中開啟")}
        </button>
      </section>}
    </div>
  </section>;
}
