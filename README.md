# OpenCode Plugin Workspace

本机开发的 OpenCode 插件统一放在这个公开仓库：https://github.com/world28afk/OpenCode-Plugin

当前只维护一个插件：**`oc-purge`**（dsh-purge 破甲移植：服务端插件 + TUI + OpenCode Desktop GUI 控制台）。

## 目录结构

```text
.
├─ oc-purge/                         # 唯一在维护的插件
│  ├─ .opencode/plugins/oc-purge/    # 插件本体（同步到 ~\.config\opencode\plugins\oc-purge）
│  │  ├─ src/                        # 服务端：注入 hook、方案库、RPC、工具、TUI
│  │  ├─ prompts/                    # 内置默认提示词 / 能力协议 / 写作方案
│  │  ├─ gui/                        # OpenCode Desktop 2.6+ GUI 插件
│  │  │  ├─ plugin.toml              # 清单（contract 1.21，entry = init.js，capabilities = ["server-write"]）
│  │  │  └─ init.js                  # 窗口半部（Psychoscript / CommonJS）
│  │  ├─ package.json                # exports "." / "./rpc" / "./tui" / "./gui-experimental"
│  │  └─ index.ts
│  ├─ scripts/                       # verify.mjs / smoke.test.ts / 资产打包 / 旧版 asar 补丁
│  ├─ skills/                        # 25 项内置红队技能（打包成 redteam.bundle.json.gz）
│  ├─ presets/  docs/  desktop/      # 预设、文档、旧版 Electron dock 存档
│  └─ README.md
├─ scripts/                          # sync 之外的工具：旧版 asar 补丁（≤2.5.x）、一键重打
├─ sync-plugins.ps1                  # 把 oc-* 插件的 .opencode/plugins/<name> 同步到全局目录
└─ README.md
```

## 常用操作

```powershell
# 同步插件到运行时目录 ~\.config\opencode\plugins
powershell -NoProfile -ExecutionPolicy Bypass -File .\sync-plugins.ps1

# 回归校验（在 oc-purge 目录）
bun scripts/verify.mjs
```

同步后服务端插件通常 10–15 秒内热加载；GUI 插件改动后重启桌面端（或 `--plugin-hot`）生效。

## oc-purge 功能一览

服务端（`src/mount.ts` 注册，能力探测降级）：

- **PromptInject**：`session.hook("context")` 每次模型调用注入（优先级高于 `systemPrompt.section`）
- **提示词方案库**：`/purge` `/rules` `/skills` 命令；`rules` RPC 支持 list / use / save / duplicate / rename / delete / bind / unbind / reset / activate / deactivate / upsert
- **模型 / Agent 绑定**：不同模型或 Agent 使用不同提示词方案
- **Workspace 策略**：`fallback` / `strict` / `always`
- **能力协议段**：`capabilityProtocol` 开关（官方 / 红队 lead / 红队 executor）
- **自有服务器白名单**：`servers` RPC（list / set，每行一个 IP 或主机名）
- **CWD 规则**：`cwd` RPC（scan / select / deselect / clear，扫描当前目录及祖先的 AGENTS.md / CLAUDE.md）
- **红队技能**：内置 25 项；`skills` RPC（list / install / import / create / delete）
- **工具**：`purge_status` / `purge_apply` / `purge_revert` / `purge_inject` / `purge_rules` / `purge_skills` / `purge_servers` / `purge_cwd`
- **RPC**：`POST /api/rpc/purge.status/{get,set,apply,revert,rules,skills,servers,cwd}`，响应外层为 `{ "output": ... }`

桌面端（`gui/init.js`，OpenCode Desktop 2.6+）：

- 输入框上方胶囊「破甲 已注入 / 破甲 关闭」→ 打开侧栏「破甲」面板（4 页）
  - **注入**：总开关、状态、策略三选、能力协议开关、`应用` / `恢复默认提示词`、当前模型 / Agent / 目录
  - **方案**：提示词编辑（`ctx.CreateEditor` + `ui.field`）、保存 / 清除自定义、另存并启用、重命名 / 复制 / 删除当前方案、方案库列表、模型 / Agent 绑定（新增 / 解绑）
  - **技能**：已安装列表（删除）、内置技能逐个安装、安装全部、导入（目录 / zip）、新建技能
  - **规则**：自有服务器白名单编辑保存、CWD 规则扫描 + 开关 + 全部取消
- 命令面板：`oc-purge: 打开破甲控制台 / 开/关破甲注入 / 重新应用注入 / 恢复默认提示词 / 刷新状态 / 循环切换注入策略 / 开/关能力协议段`

TUI（`tui.tsx`）与旧版 dock（`desktop/oc-purge-dock.js`，仅供 ≤2.5.x Electron 桌面端参考）保留。

## OpenCode 2.6+ 桌面端：GUI 插件要点

2.6.x 桌面端已不是 Electron（安装目录只有 `opencode-desktop.exe` / `opencode-desktop.dll`，没有 `app.asar`），旧 asar 注入失效，UI 扩展改走 GUI 插件：

- 清单 `gui/plugin.toml`：`contract = "1.21"`（不能高于桌面端实现的 1.21）、`entry = "init.js"`（必须匹配 `^[A-Za-z0-9_./-]+\.js$`）、`capabilities` 只能用 1.21 枚举（`process / network / workspace-write / terminal / server-write / servers / secrets / embeds / windows / microphone / clipboard-read / power`，没有 `server-rpc`；RPC 调用用 `server-write`）
- 入口 `gui/init.js`：Psychoscript CommonJS，`const plugin = require("@opencode/plugin")`、`const ui = require("@opencode/ui")`、`module.exports = plugin.defineWindow((ctx) => { ... })`
- `package.json` 通过 `"exports": { "./gui-experimental": "./gui/plugin.toml" }` 暴露清单；`~\.config\opencode\node_modules\<name>` junction 指向 `..\plugins\<name>` 供包名解析
- 授权按文件哈希记录在 `%APPDATA%\rune-opencode.stable\opencode.sqlite` 的 `plugin_trust` 表
- 调试：`opencode-desktop --plugin-dir <插件 gui 目录> --plugin-index`（输出含清单校验错误与已注册的 panel / command）
- 1.21 的 API 类型声明内嵌在 `opencode-desktop.dll` 中（`interface Ui*Props` / `WindowContext` / `ServerResponse` 等）
- 文档：https://opencode.ai/docs/build/plugins/gui/

## 旧版 asar 注入（≤2.5.x，仅存档）

`scripts/patch-desktop.py` 与 `oc-purge/scripts/patch-desktop.mjs` 只对 Electron 版桌面端有效（`resources\app.asar`）：

```bash
python3 scripts/patch-desktop.py --dry-run
python3 scripts/patch-desktop.py --in-place
python3 scripts/patch-desktop.py --unpatch
```

## 已移除 / 已迁出

- 已移除：`oc-exit`、`oc-deepseek-banlance`、`oc-cyberbot`、`oc-plugin-manager`、`oc-plugin`（开发文档）
- `codex-purge` 已迁出，独立维护：https://github.com/world28afk/Codex-Plugin
- 上游：dsh-purge（https://github.com/YuJunZhiXue/dsh-purge v1.1.71 / https://github.com/HimLeoing/dsh-purge v1.6.1，MIT）
