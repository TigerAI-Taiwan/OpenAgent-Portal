# OpenAgent Portal 社群版設計

## 上游緩衝區

1.2.0-ce 以 pi-web v0.20.0 與 pi SDK 1.7.0 為基礎。上游的接點以 `TG-HOOK:Hxx` 標記，伺服器經 `tigerai/adapter` 轉接，瀏覽器使用 `tigerai/adapter/client`。版本畫面和系統狀態都讀取 `package.json` 的版本。

`tigerai/adapter/hooks.json` 登錄 hook、RPC 建立點與已審查的上游 API 路徑。同步時執行 `node tigerai/adapter/check-hooks.mjs`，再人工審查授權與資料流。同步規則見 [DECISIONS.md](tigerai/docs/DECISIONS.md)。

## 授權與資料流

| 邊界 | 1.2.0-ce 行為 |
|---|---|
| 請求入口 | 先檢查可信 Host 與 Origin，再驗證 CE 簽章 cookie、查詢帳號目前狀態、清除外部傳入的 `x-tg-*`。頁面的 CSP framing 規則也會套用到 CE 登入轉址。 |
| 上游 API | 成員須符合路徑與方法白名單。指定對話的請求再查存取權，命令另走命令白名單。通知、排隊設定與檔案寫入由管理員操作。終端機與全域 HTTP proxy API 對 CE 全角色關閉。 |
| 讀取對話 | 清單、搜尋、用量、執行狀態和 UI 狀態維持身分過濾。側聊搜尋只讀側聊新增內容，並要求父對話可見。 |
| 複製與引用 | 個人對話可在原目錄 fork 或開側聊，跨目錄 fork 限管理員。複製成功登記擁有者與實際目的地。頻道對話禁止複製。RPC 在讀取引用來源前要求來源和目的都是同一啟用帳號的私有對話，因引用內容會寫入目的對話。 |
| 路徑與網路 | 檔案 GET 先套用成員工作區範圍，再驗證上游根目錄與真實路徑。新增檔案操作走上游的根目錄和命名檢查。CE 的全域傳出代理由伺服器營運者透過部署環境設定。 |
| 頻道 AI | 共享對話取目前成員權限的交集。範圍縮小時依既有規則封閉舊對話並重開。帳號停用後撤銷既有登入並停止其執行中與排隊中的工作。 |

頻道與帳號設計見 [COMMUNITY_EDITION.md](tigerai/docs/COMMUNITY_EDITION.md)。角色介面見 [UI-SLOTS.md](tigerai/docs/UI-SLOTS.md)。
