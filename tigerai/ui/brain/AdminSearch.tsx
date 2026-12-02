"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SearchHit, searchBrainText } from "../../brain/admin-search";
import { api } from "../kit";

type Results = ReturnType<typeof searchBrainText>;

export function AdminSearch({ english }: { english: boolean }) {
  const t = (en: string, zh: string) => english ? en : zh;
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const [results, setResults] = useState<Results>();
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => { current.current?.abort(); }, []);

  async function run(term: string, from: number, hit?: SearchHit, action?: SearchHit["actions"][number]) {
    if (busy) return;
    if (hit && action === "delete") {
      const message = hit.kind === "entry"
        ? t("Permanently delete this entry and its dependent entries?", "永久刪除這筆條目及其衍生條目？")
        : hit.kind === "suggestion"
          ? t("Permanently delete this card and its associated to-do?", "永久刪除這張卡及其待辦？")
          : t("Permanently delete this item?", "永久刪除這個項目？");
      if (!window.confirm(message)) return;
    }
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    setNotice("");
    setResults(undefined);
    try {
      if (hit && action) {
        const cleared = await api<{ mediaPurge?: string }>("brain/admin-search/clear", "POST",
          { query: term, id: hit.id, kind: hit.kind, action }, controller.signal);
        if (!cleared.ok) throw new Error();
        setNotice(action === "withdraw" ? t("Entry withdrawn.", "已撤回條目。")
          : cleared.data.mediaPurge === "complete" ? t("Deleted. SQLite media purge complete.", "已刪除，SQLite 媒體清除完成。")
            : t("Deleted. SQLite media purge incomplete.", "已刪除，SQLite 媒體清除未完成。"));
      }
      const res = await api<Results>("brain/admin-search", "POST", { query: term, offset: from }, controller.signal);
      if (!res.ok) throw new Error();
      if (controller.signal.aborted) return;
      setResults(res.data);
      setSearched(term);
      setOffset(from);
    } catch {
      if (!controller.signal.aborted) setNotice((previous) => [previous, t("Request failed.", "操作失敗。")].filter(Boolean).join(" "));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(query.trim(), 0);
  }

  const labels: Record<SearchHit["kind"], string> = {
    entry: t("Entry", "條目"), entity: t("Entity / alias", "實體／別名"), report: t("Report", "回報"),
    fact: t("Fact card terms", "事實卡詞"), suggestion: t("Suggestion", "建議卡"), todo: t("To-do", "大腦待辦"),
  };

  return <>
    <form onSubmit={submit}>
      <label>{t("Text to find", "搜尋文字")} <input className="tgx-input" required maxLength={500}
        value={query} onChange={(event) => setQuery(event.target.value)} /></label>{" "}
      <button className="tgx-btn" disabled={busy || !query.trim()}>{t("Search", "搜尋")}</button>
    </form>
    {busy && <p role="status">{t("Working…", "處理中…")}</p>}
    {notice && <p role="status">{notice}</p>}
    {results && <>
      <p>{results.compliance ? t("Compliance scope", "法遵範圍") : t("Your authorized scope", "你的授權範圍")} · {results.total} {t("matches", "筆命中")}</p>
      <ul>
        {results.hits.map((hit) => <li key={`${hit.kind}:${hit.id}`}>
          <strong>{labels[hit.kind]}</strong>{hit.withdrawn && <> · {t("Entry withdrawn", "條目已撤回")}</>}
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{hit.text}</p>
          {hit.entryId && <div>{t("Entry", "條目")} {hit.entryId}</div>}
          {hit.roomId && <div>{t("Room", "房間")} {hit.roomId}</div>}
          {hit.sources.length > 0 && <ul aria-label={t("Sources", "來源")}>
            {hit.sources.map(({ roomId, seq }) => <li key={JSON.stringify([roomId, seq])}>{roomId} #{seq}</li>)}
          </ul>}
          {hit.actions.map((action) => <button className="tgx-btn" key={action} type="button"
            onClick={() => void run(searched, 0, hit, action)}>
            {action === "withdraw" ? t("Withdraw entry", "撤回條目") : t("Delete", "刪除")}
          </button>)}
        </li>)}
      </ul>
      {offset > 0 && <button type="button" className="tgx-btn"
        onClick={() => void run(searched, Math.max(0, offset - 30))}>{t("Previous page", "上一頁")}</button>}
      {results.nextOffset !== null && <button type="button" className="tgx-btn"
        onClick={() => void run(searched, results.nextOffset!)}>{t("Next page", "下一頁")}</button>}
    </>}
  </>;
}
