"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useState } from "react";
import type { mapSummary, matrix } from "../../knowledge/map/map";
import { EvidenceDrawer, Graph, PageButtons, useMapResource } from "./Graph";

type Summary = ReturnType<typeof mapSummary>;
type Matrix = ReturnType<typeof matrix>;
type Cell = { center: string; target: string; label: string };

export function KnowledgeMap({ english }: { english: boolean }) {
  const t = (en: string, zh: string) => english ? en : zh;
  const [mode, setMode] = useState<"graph" | "matrix">("graph");
  const [page, setPage] = useState(0);
  const [center, setCenter] = useState("");
  const summary = useMapResource<Summary>("brain/map/summary?page=" + page);
  const all = summary?.data;
  const selected = all?.centers.items.find((item) => item.id === center);
  const active = center || all?.centers.items[0]?.id;
  const showGraph = (id: string) => { setCenter(id); setMode("graph"); };
  return <section style={{ minWidth: 0 }}>
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 12 }}>
      <button type="button" className="tgx-btn" aria-pressed={mode === "graph"} onClick={() => setMode("graph")}>{t("Radial graph", "輻射圖")}</button>
      <button type="button" className="tgx-btn" aria-pressed={mode === "matrix"} onClick={() => setMode("matrix")}>{t("Department matrix", "部門矩陣")}</button>
      {all && <span>{t(`${all.entryCount} confirmed entries`, `${all.entryCount} 則已確認條目`)}</span>}
    </div>
    {mode === "matrix" ? <DepartmentMatrix english={english} showGraph={showGraph} /> : <>
      {summary?.failed && <p role="status">{t("The knowledge map is unavailable.", "目前無法讀取知識地圖。")}</p>}
      {!summary && <p role="status">{t("Loading centers…", "正在讀取中心點…")}</p>}
      {all && all.entryCount > 0 && !all.centers.items.length && page === 0 &&
        <p>{t("There are no registered entities in these entries.", "這些條目目前沒有已登記的實體。")}</p>}
      {all?.entryCount === 0 && <p>{t("There are no confirmed entries to display.", "目前沒有可顯示的已確認條目。")}</p>}
      {!!all?.centers.items.length && <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {t("Center", "中心點")}
        <select className="tgx-input" value={selected?.id ?? (center ? "" : active)} onChange={(event) => showGraph(event.target.value)}>
          {center && !selected && <option value="" disabled>{t("Choose another center", "選擇其他中心點")}</option>}
          {all.centers.items.map((item) => <option key={item.id} value={item.id}>
            {item.label} · {item.alias?.qualifier}（{item.count}）
          </option>)}
        </select>
      </label>}
      <PageButtons page={page} hasMore={all?.centers.hasMore === true} onPage={(next) => { if (active) setCenter(active); setPage(next); }} t={t} />
      {active && <Graph key={active} center={active} onCenter={showGraph} english={english} />}
    </>}
  </section>;
}

function DepartmentMatrix({ english, showGraph }: { english: boolean; showGraph: (id: string) => void }) {
  const t = (en: string, zh: string) => english ? en : zh;
  const [page, setPage] = useState(0);
  const [materialPage, setMaterialPage] = useState(0);
  const [selection, setSelection] = useState<Cell>();
  const result = useMapResource<Matrix>(`brain/map/matrix?page=${page}&materialPage=${materialPage}`);
  const data = result?.data;
  if (!result) return <p role="status">{t("Loading matrix…", "正在讀取矩陣…")}</p>;
  if (!data) return <p role="status">{t("The matrix is unavailable.", "目前無法讀取矩陣。")}</p>;
  if (!data.columns.length) return <p>{t("There are no products, equipment or materials to display.", "目前沒有可顯示的產品、設備或材料。")}</p>;
  const label = (column: Matrix["columns"][number]) => column.id === "company" ? t("Company", "全公司") : column.label;
  return <section>
    {([{ title: t("Products", "產品"), rows: data.products, page, setPage },
      { title: t("Equipment and materials", "設備與材料"), rows: data.materials, page: materialPage, setPage: setMaterialPage }]).map((section) =>
      (section.rows.items.length > 0 || section.page > 0) && <section key={section.title} style={{ marginBottom: 16 }}>
        <h3>{section.title}</h3>
        <div style={{ overflowX: "auto" }}>
          <table style={{ borderSpacing: 4, width: "100%", textAlign: "center" }} aria-label={section.title}>
            <thead><tr><th scope="col">{t("Entity", "實體")}</th>
              {data.columns.map((column) => <th scope="col" key={column.id}>{label(column)}</th>)}
            </tr></thead>
            <tbody>{section.rows.items.map((row) => <tr key={row.id}>
              <th scope="row" style={{ textAlign: "start" }}>
                <button type="button" className="tgx-btn" onClick={() => showGraph(row.id)}>{row.label}</button>
              </th>
              {data.columns.map((column) => {
                const count = row.cells[column.id];
                const title = `${row.label} · ${label(column)}`;
                const selected = selection?.center === row.id && selection.target === column.id;
                return <td key={column.id}>{count ? <button type="button" className="tgx-btn"
                  aria-label={`${title}（${count}）`} aria-pressed={selected} title={title}
                  style={{ width: "100%", background: `rgba(56, 125, 205, ${0.12 + 0.36 * count / column.max})` }}
                  onClick={() => setSelection(selected ? undefined : { center: row.id, target: column.id, label: title })}>{count}</button> : "–"}</td>;
              })}
            </tr>)}</tbody>
          </table>
        </div>
        <PageButtons page={section.page} hasMore={section.rows.hasMore} onPage={(next) => { setSelection(undefined); section.setPage(next); }} t={t} />
      </section>)}
    {selection && <EvidenceDrawer key={JSON.stringify([selection.center, selection.target])} selection={{ id: selection.target, label: selection.label }}
      onClose={() => setSelection(undefined)} t={t}
      path={"brain/map/evidence?" + new URLSearchParams({ center: selection.center, target: selection.target })} />}
  </section>;
}
