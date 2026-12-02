"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useEffect, useState } from "react";
import type { practices } from "../../knowledge/graph/practice";
import { api } from "../kit";

export function Practices({ english }: { english: boolean }) {
  const [day, setDay] = useState("");
  const [pages, setPages] = useState<ReturnType<typeof practices>>();
  const [error, setError] = useState(false);
  const [quote, setQuote] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    setPages(undefined);
    setQuote(undefined);
    setError(false);
    void api<{ pages: ReturnType<typeof practices> }>("brain/practices" + (day ? "?day=" + encodeURIComponent(day) : ""),
      "GET", undefined, controller.signal).then((res) => {
      if (controller.signal.aborted) return;
      if (res.ok) setPages(res.data.pages);
      else setError(true);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [day]);
  const labels = english
    ? { single: "Single record", observed: "Observed", official: "Official", conflicted: "Conflict" }
    : { single: "單筆", observed: "觀察", official: "正式", conflicted: "衝突" };
  return <section>
    <label>{english ? "Snapshot date" : "快照日期"} <input type="date" className="tgx-input" value={day}
      onChange={(event) => setDay(event.target.value)} /></label>{" "}
    <button type="button" className="tgx-btn" onClick={() => setDay("")}>{english ? "Current" : "目前"}</button>
    {error && <p role="alert">{english ? "Practices unavailable." : "目前無法載入做法頁。"}</p>}
    {!error && !pages && <p role="status">{english ? "Loading…" : "載入中…"}</p>}
    {pages?.length === 0 && <p>{english ? "No visible practices." : "沒有可見的做法。"}</p>}
    {quote && <blockquote>{quote}</blockquote>}
    {pages?.map((page) => <details key={page.id} style={{ marginBlock: 12 }}>
      <summary>{labels[page.level]} · {page.title}</summary>
      {!!page.related.length && <p>{english ? "Related practices" : "相關做法"} · {page.related.map((peer) => peer.title).join("、")}</p>}
      <ul>{page.evidence.map((entry) => <li key={entry.id}>{entry.text}
        {entry.rule && <> · {new Date(entry.rule.effectiveFrom).toISOString().slice(0, 10)}</>}
        {" "}{entry.sources.map((source) => <button type="button" className="tgx-btn" key={source.seq}
          onClick={() => {
            setQuote(undefined);
            void api<{ text: string }>(`brain/citation/${encodeURIComponent(source.roomId)}/${source.seq}`)
              .then((response) => { if (response.ok) setQuote(response.data.text); })
              .catch(() => {});
          }}>#{source.seq}</button>)}
      </li>)}</ul>
    </details>)}
  </section>;
}
