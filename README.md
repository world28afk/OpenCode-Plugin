# OpenCode Plugin Workspace

本机开发的 OpenCode 插件统一放在这个公开仓库：https://github.com/world28afk/OpenCode-Plugin

仓库只包含一个插件：**`oc-purge`** —— dsh-purge 破甲移植（OpenCode V2 服务端插件 + TUI + OpenCode Desktop GUI 控制台）。

## 目录结构

```text
.
├─ oc-purge/                         # 插件源码与资产
│  ├─ .opencode/plugins/oc-purge/    # 插件本体（同步到 ~\.config\opencode\plugins\oc-purge）
│  │  ├─ src/                        # 服务端：注入 hook、方案库、RPC、工具、TUI
│  │  ├─ prompts/                    # 内置默认提示词 / 能力协议 / 写作方案
│  │  ├─ gui/                        # OpenCode Desktop GUI 插件
│  │  │  ├─ plugin.toml              # 清单：contract 1.21 / entry init.js / capabilities server-write
│  │  │  └─ init.js                  # 窗口半部（Psychoscript / CommonJS）
│  │  ├─ package.json                # exports "." / "./rpc" / "./tui" / "./gui-experimental"
│  │  └─ index.ts
│  ├─ scripts/                       # verify.mjs / smoke.test.ts / sync-assets.mjs / bundle-skills.mjs / armor-prelude.mjs
│  ├─ skills/                        # 25 项内置红队技能（打包成 redteam.bundle.json.gz）
│  ├─ docs/                          # 上游许可 / 披露 / 演练授权声明
│  ├─ LICENSE  README.md  tsconfig.json
├─ sync-plugins.ps1                  # 把 oc-* 插件的 .opencode/plugins/<name> 同步到全局目录
└─ README.md
```

## 常用操作

```powershell
# 同步插件到运行时目录 ~\.config\opencode\plugins
powershell -NoProfile -ExecutionPolicy Bypass -File .\sync-plugins.ps1

# 回归校验（在 oc-purge 目录）
bun scripts/verify.mjs
bun test scripts/smoke.test.ts
node scripts/armor-prelude.mjs --check
node scripts/bundle-skills.mjs --check
```

同步后服务端插件通常 10–15 秒内热加载；GUI 插件改动后重启桌面端（或带 `--plugin-hot` 启动）生效。

## oc-purge 功能一览

服务端（`src/mount.ts` 注册，能力探测降级）：

- **PromptInject**：`session.hook("context")` 每次模型调用注入（优先级高于 `systemPrompt.section`）
- **提示词方案库**：`rules` RPC 支持 list / use / save / duplicate / rename / delete / bind / unbind / reset / activate / deactivate / upsert
- **模型 / Agent 绑定**：不同模型或 Agent 使用不同提示词方案
- **Workspace 策略**：`fallback` / `strict` / `always`
- **能力协议段**：`capabilityProtocol` 开关（官方 / 红队 lead / 红队 executor）
- **自有服务器白名单**：`servers` RPC（list / set，每行一个 IP 或主机名）
- **CWD 规则**：`cwd` RPC（scan / select / deselect / clear，扫描当前目录及祖先的 AGENTS.md / CLAUDE.md）
- **红队技能**：内置 25 项；`skills` RPC（list / install / import / create / delete）
- **工具**：`purge_status` / `purge_apply` / `purge_revert` / `purge_inject` / `purge_rules` / `purge_skills` / `purge_servers` / `purge_cwd`
- **斜杠命令**：`/purge` `/rules` `/skills`
- **RPC**：`POST /api/rpc/purge.status/{get,set,apply,revert,rules,skills,servers,cwd}`，响应外层为 `{ "output": ... }`

桌面端（`gui/init.js`）：

- 输入框上方胶囊「破甲 已注入 / 破甲 关闭」→ 侧栏「破甲」面板（4 页）
  - **注入**：总开关、状态、策略三选、能力协议开关、`应用` / `恢复默认提示词`、当前模型 / Agent / 目录
  - **方案**：提示词编辑（`ctx.CreateEditor` + `ui.field`）、保存 / 清除自定义、另存并启用、重命名 / 复制 / 删除当前方案、方案库列表、模型 / Agent 绑定（新增 / 解绑）
  - **技能**：已安装列表（删除）、内置技能逐个安装、安装全部、导入（目录 / zip）、新建技能
  - **规则**：自有服务器白名单编辑保存、CWD 规则扫描 + 开关 + 全部取消
- 命令面板：`oc-purge: 打开破甲控制台 / 开/关破甲注入 / 重新应用注入 / 恢复默认提示词 / 刷新状态 / 循环切换注入策略 / 开/关能力协议段`

TUI 入口：`src/tui.tsx`。

## 桌面端 GUI 插件要点（OpenCode Desktop 2.6+）

- 清单 `gui/plugin.toml`：`contract = "1.21"`、`entry = "init.js"`（必须匹配 `^[A-Za-z0-9_./-]+\.js$`）、`capabilities` 取自契约 1.21 枚举（`process / network / workspace-write / terminal / server-write / servers / secrets / embeds / windows / microphone / clipboard-read / power`；调用 `Server.RpcAsync` 用 `server-write`）
- 入口 `gui/init.js`：Psychoscript CommonJS —— `const plugin = require("@opencode/plugin")`、`const ui = require("@opencode/ui")`、`module.exports = plugin.defineWindow((ctx) => { ... })`
- `package.json` 通过 `"exports": { "./gui-experimental": "./gui/plugin.toml" }` 暴露清单；`~\.config\opencode\node_modules\<name>` junction 指向 `..\plugins\<name>` 供包名解析
- 授权按文件哈希记录在 `%APPDATA%\rune-opencode.stable\opencode.sqlite` 的 `plugin_trust` 表
- 调试：`opencode-desktop --plugin-dir <插件 gui 目录> --plugin-index`（输出含清单校验错误与已注册的 panel / command）
- 契约 1.21 的 API 类型声明内嵌在 `opencode-desktop.dll` 中（`interface Ui*Props` / `WindowContext` / `ServerResponse` 等）
- 文档：https://opencode.ai/docs/build/plugins/gui/

## 许可与署名

上游 `dsh-purge`（https://github.com/YuJunZhiXue/dsh-purge 、https://github.com/HimLeoing/dsh-purge ）MIT License；详见 `oc-purge/LICENSE`、`oc-purge/README.md` 与 `oc-purge/docs/`。
