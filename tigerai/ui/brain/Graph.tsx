"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useEffect, useRef, useState } from "react";
import type { radial, radialEvidence } from "../../knowledge/map/map";
import { api } from "../kit";

type Radial = NonNullable<ReturnType<typeof radial>>;
type Evidence = NonNullable<ReturnType<typeof radialEvidence>>;
type Selection = { id: string; label: string };
type LocalText = (en: string, zh: string) => string;

export function useMapResource<T>(path: string) {
  const [state, setState] = useState<{ path: string; result?: { data?: T; failed?: boolean } }>({ path });
  if (state.path !== path) setState({ path });
  useEffect(() => {
    const controller = new AbortController();
    void api<T>(path, "GET", undefined, controller.signal).then((response) => {
      if (!controller.signal.aborted) setState({ path, result: response.ok ? { data: response.data } : { failed: true } });
    }).catch(() => {
      if (!controller.signal.aborted) setState({ path, result: { failed: true } });
    });
    return () => controller.abort();
  }, [path]);
  return state.path === path ? state.result : undefined;
}

export function PageButtons({ page, hasMore, onPage, t }: {
  page: number; hasMore: boolean; onPage: (page: number) => void; t: LocalText;
}) {
  if (!page && !hasMore) return null;
  return <div style={{ display: "flex", gap: 8, alignItems: "center", marginBlock: 8 }}>
    <button type="button" className="tgx-btn" disabled={!page} onClick={() => onPage(page - 1)}>{t("Previous", "上一頁")}</button>
    <span>{t(`Page ${page + 1}`, `第 ${page + 1} 頁`)}</span>
    <button type="button" className="tgx-btn" disabled={!hasMore} onClick={() => onPage(page + 1)}>{t("Next", "下一頁")}</button>
  </div>;
}

export function EvidenceDrawer({ path, selection, onClose, t }: {
  path: string; selection: Selection; onClose: () => void; t: LocalText;
}) {
  const [page, setPage] = useState(0);
  const result = useMapResource<Evidence>(path + "&page=" + page);
  const drawer = useRef<HTMLElement>(null);
  useEffect(() => drawer.current?.scrollIntoView({ block: "nearest" }), []);
  return <aside ref={drawer} aria-label={t("Source quotes", "來源原話")} style={{
    padding: 14, border: "1px solid var(--border)", borderRadius: 12, marginTop: 12,
  }}>
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
      <strong>{selection.label}</strong>
      <button type="button" className="tgx-btn" onClick={onClose}>{t("Close quotes", "關閉原話")}</button>
    </div>
    <div aria-live="polite" aria-busy={!result}>
      {!result && <p>{t("Loading quotes…", "正在讀取原話…")}</p>}
      {result?.failed && <p>{t("Quotes are unavailable.", "目前無法讀取原話。")}</p>}
      {result?.data && <p>{t(`${result.data.count} source messages`, `${result.data.count} 則來源訊息`)}</p>}
      <div style={{ maxHeight: 260, overflow: "auto" }}>
        {result?.data?.items.map((quote) => <blockquote key={`${quote.roomId}/${quote.seq}`} style={{
          whiteSpace: "pre-wrap", overflowWrap: "anywhere", borderInlineStart: "3px solid #557daf", paddingInlineStart: 12, marginBlock: 10,
        }}>{quote.text}</blockquote>)}
      </div>
    </div>
    <PageButtons page={page} hasMore={result?.data?.hasMore === true} onPage={setPage} t={t} />
  </aside>;
}

const types: Record<string, string> = { decision: "決定", commitment: "承諾", rule: "規則", fact: "事實" };
export function Graph({ center, onCenter, english }: { center: string; onCenter: (id: string) => void; english: boolean }) {
  const t: LocalText = (en, zh) => english ? en : zh;
  const [ringPage, setRingPage] = useState(0);
  const [selection, setSelection] = useState<Selection>();
  const query = new URLSearchParams({ center, ringPage: String(ringPage) });
  const result = useMapResource<Radial>("brain/graph/radial?" + query);
  const data = result?.data;
  const select = (target: Selection) => setSelection((current) => current?.id === target.id ? undefined : target);
  const showLabel = (node: Radial["nodes"][number]) => {
    if (node.id === "company") return t("Company", "全公司");
    if (node.kind === "type") return t(node.label[0].toUpperCase() + node.label.slice(1), types[node.label]);
    return node.label;
  };
  const formal = t("Formal scope", "正式歸屬");
  const cooccurrence = t("Co-mentioned entities", "共同提及");
  return <section aria-label={t("Radial graph", "輻射關係圖")} aria-busy={!result}>
    {!result && <p>{t("Loading graph…", "正在讀取關係圖…")}</p>}
    {result?.failed && <p role="status">{t("This graph is unavailable.", "目前無法讀取此關係圖。")}</p>}
    {data && <div style={{ overflowX: "auto", borderRadius: 16 }}>
      <div style={{
        minWidth: 520, aspectRatio: "4 / 3", position: "relative", color: "#eef6ff",
        background: "radial-gradient(ellipse at center, #233e5c, #121f33 65%, #0c1626)",
      }}>
        {[35, 68, 78].map((size) => <div key={size} aria-hidden="true" style={{
          position: "absolute", inset: "50% auto auto 50%", translate: "-50% -50%",
          width: size + "%", height: size + "%", border: "1px solid #92a9c429", borderRadius: "50%",
        }} />)}
        {data.edges.map((edge) => {
          const from = data.nodes[0];
          const to = data.nodes.find((node) => node.id === edge.to)!;
          const relation = edge.kind === "formal" ? formal : cooccurrence;
          const label = `${showLabel(from)} · ${showLabel(to)}（${relation}）`;
          const dx = (to.x - from.x) / 800;
          const dy = (to.y - from.y) / 800;
          const angle = Math.atan2(dy, dx);
          return <button key={edge.id} type="button" aria-label={label} aria-pressed={selection?.id === edge.id} title={label}
            onClick={() => select({ id: edge.id, label })} style={{
              position: "absolute", left: "50%", top: "50%", width: Math.hypot(dx, dy) * 100 + "%",
              height: 16, padding: 0, border: 0, background: "transparent", cursor: "pointer",
              transformOrigin: "left center", transform: `translateY(-50%) rotate(${angle}rad)`,
            }}>
            <span aria-hidden="true" style={{
              display: "block", width: "100%", borderTop: `${selection?.id === edge.id ? 4 : 2}px ${edge.kind === "formal" ? "solid #66c6f1" : "dashed #e8ba75"}`,
            }} />
          </button>;
        })}
        {data.nodes.map((node) => {
          const isCenter = node.id === data.center;
          const label = showLabel(node);
          const color = isCenter ? "#a6e9ff" : node.alias ? "#e8ba75" : "#66c6f1";
          return <div key={node.id} style={{
            position: "absolute", left: node.x / 8 + "%", top: node.y / 6 + "%", translate: "-50% -50%",
            width: node.radius * 2 / 8 + "%", aspectRatio: "1",
          }}>
            <button type="button" aria-label={t(`Show quotes for ${label}`, `查看 ${label} 的原話`)}
              aria-pressed={selection?.id === node.id} title={label} onClick={() => select({ id: node.id, label })} style={{
                width: "100%", height: "100%", border: `2px solid ${color}`, borderRadius: "50%",
                color: "#fff", background: isCenter ? "#215984" : "#19324c", fontWeight: 700, cursor: "pointer",
                boxShadow: selection?.id === node.id ? `0 0 0 4px ${color}` : `0 0 22px ${color}33`,
              }}>{node.count}</button>
            <span aria-hidden="true" title={label} style={{
              display: "block", position: "absolute", width: isCenter ? 200 : 108, left: "50%", translate: "-50%",
              textAlign: "center", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
              fontSize: isCenter ? 15 : 12, fontWeight: 650, pointerEvents: "none", textShadow: "0 1px 4px #000",
            }}>{label}</span>
          </div>;
        })}
      </div>
    </div>}
    {data && <div style={{ display: "flex", flexWrap: "wrap", gap: 12, fontSize: 13, marginBlock: 8 }}>
      <span>{t("Solid · ", "實線・")}{formal}</span>
      <span>{t("Dashed · ", "虛線・")}{cooccurrence}</span>
    </div>}
    <PageButtons page={ringPage} hasMore={data?.hasMore === true} onPage={(page) => { setRingPage(page); setSelection(undefined); }} t={t} />
    {data && data.nodes[0].alias!.spellings.length > 1 && <p>
      {data.nodes[0].alias!.provisional ? t("Provisional aliases", "暫定別名") : t("Aliases", "別名")}
      {" · "}{data.nodes[0].alias!.spellings.join("、")}
    </p>}
    {data?.hints.map((hint) => <p key={JSON.stringify(hint.members)}>
      {hint.state === "conflict" ? t("Alias conflict", "別名衝突") : hint.state === "split" ? t("Kept separate", "維持分開") : t("Possible aliases", "可能是別名")}
      {" · "}{hint.names.join(" / ")}
    </p>)}
    {data && data.nodes.some((node) => node.alias && node.id !== data.center) && <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
      {data.nodes.filter((node) => node.alias && node.id !== data.center).map((node) =>
        <button type="button" className="tgx-btn" key={node.id} onClick={() => onCenter(node.id)}>
          {t(`Center on ${node.label}`, `以 ${node.label} 為中心`)}
        </button>)}
    </div>}
    {data && selection && <EvidenceDrawer key={selection.id} selection={selection} onClose={() => setSelection(undefined)} t={t}
      path={"brain/graph/evidence?" + new URLSearchParams({ center, ringPage: String(ringPage), target: selection.id })} />}
  </section>;
}
