"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../kit";
import type { EntryView } from "../../knowledge/entries/service";
import type { Source, SourceRef } from "../../knowledge/sources";

type Room = { id: string; name: string; isMember: boolean; unit_id?: string | null };
const labels = {
  decision: ["Decision", "決定"], commitment: ["Commitment", "承諾"], rule: ["Rule", "規則"], fact: ["Fact", "事實"],
  candidate: ["Pending review", "待確認"], confirmed: ["Confirmed", "已確認"], withdrawn: ["Withdrawn", "已撤回"],
  expired: ["Expired", "已失效"], scheduled: ["Scheduled", "尚未生效"],
} as const;
const dateInput = (ms: number | null | undefined) => ms == null ? "" : new Date(ms).toISOString().slice(0, 10);
type Words = (en: string, zh: string) => string;

function SourcePicker({ rooms, t, onPick }: { rooms: Room[]; t: Words; onPick: (source: SourceRef) => void }) {
  const [roomId, setRoomId] = useState("");
  const [before, setBefore] = useState<number>();
  const [sources, setSources] = useState<Source[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!roomId) return;
    let current = true;
    api<{ sources: Source[] }>(`brain/sources/${encodeURIComponent(roomId)}${before ? `?before=${before}` : ""}`)
      .then((result) => {
        if (!current) return;
        setSources(result.ok ? result.data.sources : []);
        setError(result.ok ? "" : (result.data.error ?? "Error"));
      }).catch(() => { if (current) setError("Error"); });
    return () => { current = false; };
  }, [roomId, before]);
  return <fieldset>
    <legend>{t("Message evidence", "來源訊息")}</legend>
    <select className="tgx-input" aria-label={t("Source room", "來源頻道")} value={roomId} onChange={(event) => {
      setSources([]); setError(""); setBefore(undefined); setRoomId(event.target.value);
    }}>
      <option value="">{t("Choose a room", "選擇頻道")}</option>
      {rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
    </select>
    {error && <p role="alert">{error}</p>}
    <ul style={{ maxHeight: 160, overflow: "auto" }}>
      {sources.map((source) => <li key={source.seq}>
        <button type="button" onClick={() => onPick({ roomId: source.roomId, seq: source.seq })}>
          #{source.seq} {source.text.slice(0, 160)}
        </button>
      </li>)}
    </ul>
    {sources.length === 40 && <button type="button" onClick={() => {
      setBefore(sources[sources.length - 1].seq); setSources([]);
    }}>{t("Older messages", "較早訊息")}</button>}
    {before !== undefined && <button type="button" onClick={() => {
      setBefore(undefined); setSources([]);
    }}>{t("Latest messages", "最新訊息")}</button>}
  </fieldset>;
}

export function Entries({ english }: { english: boolean }) {
  const t: Words = (en, zh) => english ? en : zh;
  const [entries, setEntries] = useState<EntryView[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [sources, setSources] = useState<SourceRef[]>([]);
  const [completionSource, setCompletionSource] = useState<SourceRef>();
  const [newEntry, setNewEntry] = useState(false);
  const [type, setType] = useState<EntryView["type"]>("decision");
  const [editor, setEditor] = useState<{ id: string; action: "validity" | "report" | "proposeCompletion" }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const result = await api<{ entries: EntryView[] }>("brain/entries");
      if (!result.ok) throw new Error(result.data.error ?? "Error");
      setEntries(result.data.entries);
    } catch (error) {
      setEntries([]);
      throw error;
    }
  }

  useEffect(() => {
    refresh().catch((e: Error) => setError(e.message)).finally(() => setLoading(false));
    api<{ rooms: Room[] }>("rooms").then((r) => {
      if (r.ok) setRooms(r.data.rooms.filter((room) => room.isMember));
    }).catch(() => {});
  }, []);

  async function submit(path: string, method: string, data: unknown, done?: () => void) {
    setBusy(true);
    setError("");
    try {
      const result = await api(path, method, data);
      await refresh();
      if (!result.ok) throw new Error(result.data.error ?? "Error");
      done?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const groupId = data.get("group");
    const name = data.get("entityName");
    const qualifier = data.get("entityQualifier");
    void submit("brain/entries", "POST", {
      type, content: data.get("content"), sources,
      scope: groupId ? { kind: "dept", groupId } : { kind: "company" },
      validFrom: data.get("validFrom"), validTo: data.get("validTo"), effectiveFrom: data.get("effectiveFrom"),
      ruleId: data.get("ruleId") || undefined,
      dependencies: data.getAll("dependency"),
      entityRefs: data.getAll("entityRef"),
      entities: name || qualifier ? [{ name, qualifier }] : [],
    }, () => { setNewEntry(false); setSources([]); });
  }

  function change(entry: EntryView, action: string, extra = {}) {
    void submit(`brain/entries/${entry.id}`, "PATCH", { ...extra, action, revision: entry.revision }, () => setEditor(undefined));
  }

  const confirmed = entries.filter((entry) => entry.storedStatus === "confirmed");
  const registered = [...new Map(confirmed.flatMap((entry) => entry.entities.map((entity) => [entity.id, entity] as const))).values()];
  const groups = [...new Set(rooms.flatMap((room) => room.unit_id ? [room.unit_id] : []))];
  return <div>
    {error && <p role="alert">{error}</p>}
    <button type="button" onClick={() => setNewEntry(!newEntry)}>{newEntry ? t("Cancel", "取消") : t("New candidate", "新增候選條目")}</button>
    <button type="button" disabled={busy || loading} onClick={() => {
      setError(""); void refresh().catch((e: Error) => setError(e.message));
    }}>{t("Refresh", "重新整理")}</button>
    {newEntry && <form onSubmit={create}>
      <fieldset disabled={busy} style={{ display: "grid", gap: 8 }}>
        <label>{t("Type", "類型")} <select name="type" value={type} onChange={(e) => setType(e.target.value as EntryView["type"])}>
          {(["decision", "commitment", "rule", "fact"] as const).map((option) => <option key={option} value={option}>{labels[option][english ? 0 : 1]}</option>)}
        </select></label>
        <label>{t("Content", "內容")} <textarea className="tgx-input" name="content" required maxLength={4000} /></label>
        <label>{t("Scope", "範圍")} <select name="group">
          <option value="">{t("Company", "公司")}</option>
          {groups.map((id) => <option key={id} value={id}>{rooms.find((room) => room.unit_id === id)?.name ?? id}</option>)}
        </select></label>
        {type === "rule" ? <>
          <label>{t("Effective from", "生效日")} <input type="date" name="effectiveFrom" required /></label>
          <label>{t("Rule series", "規則系列")} <select name="ruleId">
            <option value="">{t("New rule", "新增規則")}</option>
            {confirmed.filter((entry) => entry.rule?.ruleId === entry.id).map((entry) =>
              <option key={entry.id} value={entry.id}>{entry.content.slice(0, 80)}</option>)}
          </select></label>
        </> : <label>{t("Valid from", "有效起日")} <input name="validFrom" type="date" /></label>}
        <label>{type === "commitment" ? t("Due date", "到期日") : t("Valid until", "有效迄日")} <input name="validTo" type="date" /></label>
        <SourcePicker rooms={rooms} t={t} onPick={(ref) => setSources((old) => old.some((source) => source.seq === ref.seq) ? old : [...old, ref])} />
        {sources.map((source) => <button key={source.seq} type="button" onClick={() => setSources((old) => old.filter((ref) => ref.seq !== source.seq))}>
          {t("Remove", "移除")} {rooms.find((room) => room.id === source.roomId)?.name} #{source.seq}
        </button>)}
        {!!confirmed.length && <label>{t("Required entries", "必要條目")} <select name="dependency" multiple>
          {confirmed.map((entry) => <option key={entry.id} value={entry.id}>{entry.content.slice(0, 80)}</option>)}
        </select></label>}
        {registered.length && <label>{t("Registered entities", "已登記實體")} <select name="entityRef" multiple>
          {registered.map((entity) =>
            <option key={entity.id} value={entity.id}>{entity.name}（{entity.qualifier}）</option>)}
        </select></label>}
        <label>{t("New entity name", "新增實體名稱")} <input name="entityName" maxLength={128} /></label>
        <label>{t("Disambiguation", "識別說明")} <input name="entityQualifier" maxLength={256} /></label>
        <button disabled={!sources.length}>{t("Submit for review", "送出審核")}</button>
      </fieldset>
    </form>}
    {loading ? <p>{t("Loading…", "載入中…")}</p> : !entries.length && <p>{t("No entries", "目前沒有條目")}</p>}
    {entries.map((entry) => <article key={entry.id} style={{ borderTop: "1px solid var(--border)", paddingBlock: 12 }}>
      <strong>{labels[entry.type][english ? 0 : 1]} · {labels[entry.status][english ? 0 : 1]}</strong>
      <p style={{ whiteSpace: "pre-wrap" }}>{entry.content}</p>
      <p>{entry.scope.kind === "company" ? t("Company", "公司") :
        rooms.find((room) => entry.scope.kind === "dept" && room.unit_id === entry.scope.groupId)?.name ?? t("Department", "部門")}</p>
      {entry.rule && <p>{t("Effective", "生效")} {dateInput(entry.rule.effectiveFrom)}
        {entry.rule.publishedAt !== null && <> · {t("Published", "公布")} {new Date(entry.rule.publishedAt).toLocaleString()}</>}
      </p>}
      {!entry.rule && (entry.validFrom !== null || entry.validTo !== null) && <p>{dateInput(entry.validFrom)} ～ {dateInput(entry.validTo)}</p>}
      {entry.dueUnknown && <p>{t("Due date unknown", "期限未知")}</p>}
      {entry.overdue && <p>{t("Overdue", "已逾期")}</p>}
      {entry.completion && <p>{entry.completion.completedAt === null ? t("Completion proposed", "待確認完成") : t("Completed", "已完成")}</p>}
      {entry.entities.map((entity) => <p key={entity.id}>{entity.name}（{entity.qualifier}）</p>)}
      <details><summary>{t("Evidence", "來源")}</summary>
        {entry.sources.map((source) => <blockquote key={source.seq}>
          {rooms.find((room) => room.id === source.roomId)?.name ?? source.roomId} #{source.seq} {source.text}
        </blockquote>)}
      </details>
      {entry.reports.map((report) => <p key={report.id}>
        {report.kind === "correction" ? t("Correction", "更正") : t("Error report", "錯誤回報")} · {report.text}
      </p>)}
      {entry.actions.confirm && <button disabled={busy} onClick={() => change(entry, "confirm")}>{t("Confirm", "確認")}</button>}
      {entry.actions.complete && <button disabled={busy} onClick={() => change(entry, "complete")}>{t("Confirm completion", "確認完成")}</button>}
      {entry.actions.withdraw && <button disabled={busy} onClick={() => change(entry, "withdraw")}>{t("Withdraw", "撤回")}</button>}
      {entry.actions.restore && <button disabled={busy} onClick={() => change(entry, "restore")}>{t("Restore", "還原")}</button>}
      {(["validity", "proposeCompletion", "report"] as const).map((action) => entry.actions[action] &&
        <button key={action} disabled={busy} onClick={() => { setCompletionSource(undefined); setEditor({ id: entry.id, action }); }}>
          {action === "validity" ? t("Edit validity", "編輯有效期") :
            action === "proposeCompletion" ? t("Propose completion", "提案完成") : t("Report or correct", "回報／更正")}
        </button>)}
      {editor?.id === entry.id && <form key={editor.action} onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const extra = editor.action === "proposeCompletion" ? { source: completionSource } :
          editor.action === "report" ? { kind: data.get("kind"), text: data.get("text") } :
            { validFrom: data.get("validFrom") ?? undefined, validTo: data.get("validTo") };
        change(entry, editor.action, extra);
      }}>
        <fieldset disabled={busy}>
          {editor.action === "proposeCompletion" && <>
            <SourcePicker rooms={rooms} t={t} onPick={setCompletionSource} />
            {completionSource && <p>{rooms.find((room) => room.id === completionSource.roomId)?.name} #{completionSource.seq}</p>}
          </>}
          {editor.action === "report" && <>
            <select name="kind" aria-label={t("Report type", "回報類型")}>
              <option value="error">{t("Error", "錯誤")}</option>
              <option value="correction">{t("Correction", "更正")}</option>
            </select>
            <textarea name="text" aria-label={t("Report text", "回報內容")} required maxLength={2000} />
          </>}
          {editor.action === "validity" && <>
            {!entry.rule && <label>{t("Valid from", "有效起日")} <input type="date" name="validFrom" defaultValue={dateInput(entry.validFrom)} /></label>}
            <label>{t("End date", "迄日")} <input type="date" name="validTo" defaultValue={dateInput(entry.validTo)} /></label>
          </>}
          <button disabled={editor.action === "proposeCompletion" && !completionSource}>{t("Submit", "送出")}</button>
          <button type="button" onClick={() => setEditor(undefined)}>{t("Cancel", "取消")}</button>
        </fieldset>
      </form>}
    </article>)}
  </div>;
}
