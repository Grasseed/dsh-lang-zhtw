# dsh-lang-zhtw

[繁體中文] · [English](README.en.md)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的繁體中文（台灣）語言包。

用 [OpenCC](https://github.com/BYVoid/OpenCC)（`s2twp`：字元＋台灣用詞轉換）加上小規模用詞校正表，把 DSH 內建的簡體中文介面字典轉換成繁體，並在客戶端語言選單註冊 **繁體中文（台灣）**。沒有覆蓋的字串會自動退回內建的簡體字典——安裝這個語言包不會弄壞任何東西。

- 目前涵蓋：從 DSH 0.2.2-rc.5 內建介面字典抽出的 **72 個命名空間／3,258 條字串**，另有 **517 條外掛卡片顯示文字**（見下方「外掛卡片顯示文字」）。
- 純語言包：只有一個客戶端模組，不需要 Host 服務、不需要建置步驟。

## 安裝

### npm 安裝（推薦，支援一鍵更新）

在 DSH Desktop：側欄 **外掛／插件** → **新增外掛** → 直接輸入 `dsh-lang-zhtw` 安裝。之後有新版時，外掛頁會出現「可更新」按鈕，點一下即可更新。

安裝完成後，打開 **設定 → 一般 → 語言**，選擇 **繁體中文（台灣）**。

開源 CLI（`npx @deepseek-ai/dsh`）也可直接安裝：

```sh
dsh plugin --profile web add dsh-lang-zhtw
```

### 從 Git 倉庫安裝（備選）

1. `git clone https://github.com/Grasseed/dsh-lang-zhtw`
2. 在 DSH Desktop：側欄 **外掛／插件** → **新增外掛** → 選擇 clone 下來的資料夾（或直接填 Git 倉庫地址 `https://github.com/Grasseed/dsh-lang-zhtw.git`）。
3. 打開 **設定 → 一般 → 語言**，選擇 **繁體中文（台灣）**。

從 Git 安裝的後續更新：先解除安裝、再重新安裝同一個地址（會抓最新 main）。

開源 CLI 從 Git 安裝：

```sh
dsh plugin --profile web add github:Grasseed/dsh-lang-zhtw
```

（desktop profile 由 Electron 應用程式自己管理，請改用應用內的外掛面板。）

### 手動 patch（進階）

在你的 profile `cordis.patch.yml` 加一段：

```yaml
- insert:
    - id: lang-zhtw
      name: '/絕對路徑/dsh-lang-zhtw/index.js'
```

絕對路徑的列會被直接以 ES module import，而 Node 不能 import 裸目錄——所以要指到 `index.js`，不能只指資料夾。刪掉這段即解除安裝。

## 運作原理

只使用官方語言包 API（`@deepseek-ai/dsh-client-locale`）：

```js
ctx.locale.addLanguage({ id: 'zh-TW', label: '繁體中文（台灣）', fallback: 'zh' })
ctx.locale.register(ns, 'zh-TW', dict) // 每個命名空間
```

查詢鏈為 `zh-TW → zh → en`，未翻的字串安全退回。

### 外掛卡片顯示文字（meta 覆蓋）

外掛管理頁各套件卡片與列的標題／說明**不走命名空間字典**：Host 讀取每個套件自帶的 `locale/<lang>.json`（`meta.title` / `meta.description`），客戶端經 `ctx.locale.resolveText` 依目前語言的 fallback 鏈解析。內建套件都沒有 `zh-TW.json`，所以 zh-TW 會退回簡體。官方語言包 API 沒有為此提供覆蓋機制，因此這個語言包另外做一件事：在 `apply()` 中以自身 effect 包裝共享的 `resolveText`，把解析結果對照 `client.js` 內的 `META_TABLE`（簡體原文 → 繁體譯文，由 `tools/extract-meta-overrides.mjs` 從安裝版 DSH 的全部 `locale/zh.json` 產生，同一條 OpenCC＋校正表管線）。比對以「解析後的字串」為準，因此 en／ja 等其他語言完全不受影響；表沒涵蓋的字串照舊退回簡體。

## 已知限制

- **第三方主題／外掛的內嵌文字**：有些外掛（例如 `dsh-claude-style`）把文案以自帶的 `{zh, en}` 文字表內嵌在自己的 bundle 裡，選字邏輯自走語言前綴退回，不走 DSH 的語言註冊系統——這類字串（如側欄的「編輯側欄…」「進行中／已歸檔」「正在準備工具呼叫」等）語言包無法覆蓋，只能由該外掛上游加 `zh-TW` 條目、或改走 `ctx.locale.resolveText`。
- 少數字串放在元件內嵌的 text map、不走語言註冊系統（例如「模式說明」的長篇指南文字）；這些會退回簡體，只能由上游修正。外掛詳情頁的長篇說明（`meta.detail` 指向的 Markdown 檔）同屬 Host 端檔案，客戶端無法覆蓋。
- 用詞來自 OpenCC 的台灣用詞慣例加上一張可維護的校正表（如 `权限 → 權限`、`计划 → 計畫`、`扩展 → 擴展`）。想改用語請調整 `tools/build-plugin.mjs` 的校正表。
- 字典與版本綁定；升級 DSH 後請重新生成（見下方）。

## 為新版 DSH 重新生成

```sh
# 1. 解開已安裝的 app（macOS 例）
npx -y @electron/asar extract "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar" /tmp/dsh-asar-x
# 2. 由每個 register() 呼叫點抽出全部語言字典（const NS 慣例）
node tools/extract-dicts4.mjs /tmp/dsh-asar-x/dsh
# 3. OpenCC 轉換並重新產出 client.js（先跑一次 `npm install`）
node tools/build-plugin.mjs
# 4. 補齊既有命名空間裡的「新鍵」漂移
node tools/patch-missing-keys.mjs /tmp/dsh-asar-x/dsh
# 5. 補齊「整包缺失」的命名空間（register(ns, {en,zh}) 成對結構）
node tools/extract-ns-registers.mjs /tmp/dsh-asar-x/dsh
# 6. 重新生成外掛卡片顯示文字的 META_TABLE
node tools/extract-meta-overrides.mjs /tmp/dsh-asar-x/dsh
```

所有工具皆為追加式且冪等，不會覆蓋你手工修改過的條目。

## 授權

MIT © 2026 Grasseed
