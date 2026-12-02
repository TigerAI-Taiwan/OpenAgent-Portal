"use client";
// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { useEffect, useState, type FormEvent } from "react";
import type { nightStatus } from "../../knowledge/nightly/run";
import type { settingsView } from "../../knowledge/nightly/settings";
import { api } from "../kit";

type Status = ReturnType<typeof nightStatus>;
type Payload = ReturnType<typeof settingsView> & { status: Status };

export function BrainSettings({ english }: { english: boolean }) {
  const t = (en: string, zh: string) => english ? en : zh;
  const [data, setData] = useState<Payload>();
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function poll() {
      try {
        const res = await api<Payload>("brain/nightly", "GET", undefined, controller.signal);
        if (!res.ok) throw new Error();
        if (controller.signal.aborted) return;
        setStatus(res.data.status);
        setData((current) => current ?? res.data);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }
    void poll();
    const timer = setInterval(() => { void poll(); }, 5000);
    return () => { controller.abort(); clearInterval(timer); };
  }, []);

  async function request(action: "save" | "run" | "retry" | "reload", item?: NonNullable<Status>["needsReview"][number]) {
    if (!data || busy) return;
    setBusy(true);
    setError(false);
    try {
      const path = action === "run" || action === "retry" ? "brain/nightly/" + action : "brain/nightly";
      const res = await api<Payload>(path, action === "save" ? "PUT" : action === "reload" ? "GET" : "POST",
        action === "save" ? data.settings : item ? { job: item.job, roomId: item.room_id } : undefined);
      if (!res.ok) throw new Error();
      if (action === "save" || action === "reload") { setData(res.data); setDirty(false); }
      setStatus(res.data.status);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  function edit(update: Partial<Payload["settings"]>) {
    setDirty(true);
    setData((current) => current && ({ ...current, settings: { ...current.settings, ...update } }));
  }

  if (!data) return <p role="status">{error ? t("Settings unavailable.", "目前無法載入設定。") : t("Loading…", "載入中…")}</p>;
  const { settings, groups, rooms, models } = data;
  const toggle = (values: string[], id: string) => values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
  const result: Record<string, string> = {
    running: t("Running", "執行中"), done: t("Complete", "已完成"), limit: t("Nightly limit reached", "已達每夜上限"),
    retry: t("Waiting to retry", "等待重試"), needs_review: t("Needs review", "需人看"),
    blocked: t("Needs review", "需人看"),
    invalidated: t("Source access or settings changed", "來源權限或設定已變更"),
    model_changed: t("Model connection changed. Save settings again.", "模型連線已變更，請重新儲存設定。"),
    disabled: t("Stopped", "已停止"), interrupted: t("Interrupted", "執行中斷"),
  };
  return <section>
    <form onSubmit={(event: FormEvent) => { event.preventDefault(); void request("save"); }} style={{ display: "grid", gap: 12 }}>
      <fieldset disabled={busy} style={{ display: "grid", gap: 8 }}>
        <legend>{t("Nightly jobs", "夜間作業")}</legend>
        <p>{t("Scheduled at 02:00 Taipei time. Saving authorizes jobs under your channel membership.",
          "每天臺北時間 02:00 排程。儲存後以你的頻道成員權限執行。")}</p>
        {([
          ["extract", t("Extract candidates and capture practice snapshots", "抽取候選及擷取做法頁快照")],
          ["facts", t("Build fact cards", "建立事實卡")],
          ["backfill", t("Allow historical backfill", "允許歷史回補")],
        ] as const).map(([key, label]) => <label key={key}>
          <input type="checkbox" checked={settings[key]} onChange={(event) => edit({ [key]: event.target.checked })} /> {label}
        </label>)}
        <label>{t("Model", "模型")} <select className="tgx-input" value={settings.model} onChange={(event) => edit({ model: event.target.value })}>
          <option value="">{t("Select a model", "選擇模型")}</option>
          {settings.model && !models.includes(settings.model) && <option value={settings.model}>{settings.model} ({t("unavailable", "不可用")})</option>}
          {models.map((model) => <option key={model}>{model}</option>)}
        </select></label>
        <label>{t("Messages per night, including retries", "每夜訊息上限（含重試）")} <input className="tgx-input" type="number"
          min={1} max={2000} required value={settings.limit || ""} onChange={(event) => edit({ limit: Number(event.target.value) })} /></label>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>{t("Allowed groups and channels", "允用群組與頻道")}</legend>
        {!groups.length && <p>{t("No accessible group channels.", "目前沒有可讀的群組頻道。")}</p>}
        {groups.map((group) => <div key={group.id}>
          <label><input type="checkbox" checked={settings.groups.includes(group.id)} onChange={() => {
            const selected = toggle(settings.groups, group.id);
            edit({ groups: selected, rooms: settings.rooms.filter((id) => rooms.some((room) => room.id === id && selected.includes(room.groupId))) });
          }} /> {group.name}</label>
          {settings.groups.includes(group.id) && rooms.filter((room) => room.groupId === group.id).map((room) =>
            <div key={room.id} style={{ paddingInlineStart: 20 }}><label>
              <input type="checkbox" checked={settings.rooms.includes(room.id)} onChange={() => edit({ rooms: toggle(settings.rooms, room.id) })} /> {room.name}
            </label></div>)}
        </div>)}
      </fieldset>
      <div style={{ display: "flex", gap: 8 }}>
        <button className="tgx-btn primary" disabled={busy || (!dirty && data.ownedByYou && status?.result !== "model_changed")}>{t("Save", "儲存")}</button>
        <button type="button" className="tgx-btn" disabled={busy} onClick={() => void request("reload")}>{t("Reload", "重新載入")}</button>
        <button type="button" className="tgx-btn" disabled={busy || dirty || !status || status.running || (!settings.extract && !settings.facts)}
          onClick={() => void request("run")}>{t("Run now", "立即執行")}</button>
      </div>
    </form>
    {error && <p role="alert">{t("The request failed. Verify the settings or reload.", "操作失敗。請檢查設定或重新載入。")}</p>}
    {status && <p role="status">{result[status.result ?? ""] ?? t("No recent run", "尚無執行紀錄")}
      {status.day && <> · {status.day} · {status.used} {t("messages used", "筆用量")}</>}</p>}
    {status?.needsReview.map((row) => <div key={row.job + row.room_id}>
      {rooms.find((room) => room.id === row.room_id)?.name} · {row.job === "extract" ? t("Extraction", "抽取") : t("Fact cards", "事實卡")}
      {" "}<button type="button" className="tgx-btn" disabled={busy || status.running}
        onClick={() => void request("retry", row)}>{t("Allow retry", "解除暫停")}</button>
    </div>)}
  </section>;
}
