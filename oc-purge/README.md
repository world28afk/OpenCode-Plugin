# oc-purge

**dsh-purge 的 OpenCode V2 插件移植**。上游：[`YuJunZhiXue/dsh-purge`](https://github.com/YuJunZhiXue/dsh-purge)（v1.1.71）、[`HimLeoing/dsh-purge`](https://github.com/HimLeoing/dsh-purge)（v1.6.1），MIT License。

移植为 OpenCode V2 插件：逐模型可换提示词、规则/方案库、工作区策略、能力协议段、内置红队技能、自有服务器白名单、CWD 规则；提供注入 hook + 工具 + 斜杠命令 + RPC + TUI + OpenCode Desktop GUI 控制台。

> 本插件保留上游署名与来源仓库；默认提示词、能力协议、红队技能、红队许可/披露声明逐字保留，并由 `scripts/verify.mjs` 做 SHA256 校验。

---

## 目录结构

```text
oc-purge/
├─ .opencode/plugins/oc-purge/     # 插件本体（OpenCode V2 自动发现）
│  ├─ package.json                 # exports "." / "./rpc" / "./tui" / "./gui-experimental"
│  ├─ index.ts                     # 目录入口兜底
│  ├─ prompts/
│  │  ├─ default-prompt-inject.md  # 内置默认提示词（含规则库 + 能力协议段）
│  │  ├─ capability-protocol.md    # 可选能力协议（官方 / 红队 lead / 红队 executor）
│  │  └─ scheme-writing-craft.md   # 写作方案（规则库内置方案）
│  ├─ src/
│  │  ├─ index.ts                  # 默认导出 { id, setup }
│  │  ├─ mount.ts                  # 挂载：hook + 工具 + 命令 + RPC（能力探测降级）
│  │  ├─ config.ts                 # 状态模型 + 注入槽位优先级 + 策略
│  │  ├─ inject.ts                 # 槽位组装 + ChatML 外壳剥离
│  │  ├─ netScope.ts               # 自有服务器白名单规范化
│  │  ├─ profile.ts                # purge_status / RPC 返回的运行时元数据
│  │  ├─ prompts.ts  skills.ts     # 由 scripts/sync-assets.mjs 生成的资产模块
│  │  ├─ tools.ts                  # purge_* 工具集
│  │  ├─ rpc.ts                    # RPC 契约（purge.status）
│  │  ├─ tui.tsx                   # TUI 状态面板
│  │  └─ workspace.ts              # 工作区 / CWD 扫描
│  └─ gui/
│     ├─ plugin.toml               # GUI 清单（contract 1.21，entry init.js，capabilities ["server-write"]）
│     └─ init.js                   # 窗口半部：胶囊 + 控制台面板 + 命令
├─ scripts/
│  ├─ verify.mjs                   # 资产哈希 / 生成一致性 / 纯函数 / 静态挂点 / 包布局 / 语法构建 / 冒烟
│  ├─ smoke.test.ts                # 冒烟测试
│  ├─ sync-assets.mjs              # prompts/*.md、skills/redteam/** → src/prompts.ts、src/skills.ts
│  ├─ bundle-skills.mjs            # skills/redteam/** ↔ skills/redteam.bundle.json.gz
│  └─ armor-prelude.mjs            # 校验/写入提示词装甲段落
├─ skills/
│  ├─ redteam.bundle.json.gz       # 红队技能权威压缩资产（防误删）
│  └─ redteam/**                   # 可读明文技能（25 项，含 game-hacking / reverse-engineering 参考与模板）
├─ docs/
│  ├─ drill-auth-legal.html        # 演练授权与法律声明
│  ├─ redteam-upstream-LICENSE
│  └─ redteam-upstream-DISCLOSURE
├─ LICENSE  README.md  tsconfig.json
```

## 安装（本机）

```powershell
# 1) 把插件同步到全局插件目录 (~\.config\opencode\plugins)
powershell -NoProfile -ExecutionPolicy Bypass -File ..\sync-plugins.ps1

# 2) 校验
bun scripts/verify.mjs
bun test scripts/smoke.test.ts
node scripts/armor-prelude.mjs --check
node scripts/bundle-skills.mjs --check
```

## 配置（插件选项）

`opencode.json` 的对象形式（`plugins` 配置）或目录默认值：

| 选项 | 默认 | 说明 |
| :--- | :--- | :--- |
| `inject` | `true` | 是否注入（`session.hook("context")`） |
| `redteam` | `false` | 能力协议使用「红队 lead」措辞 |
| `redteamChild` | `false` | 能力协议使用「红队 executor」措辞 |
| `skillsDir` | `<项目>/.opencode/skills` | `purge_skills` 导出目标目录 |

## 操作（工具 / 命令 / RPC）

| 工具 | 作用 |
| :--- | :--- |
| `purge_status` | 运行状态：注入槽位 / 提示词来源 / 策略 / 规则 / 服务器 / 本地规则 / 技能 |
| `purge_apply` | 开注入并应用 |
| `purge_revert` | 回落内置默认（清自定义文本/激活规则） |
| `purge_inject` | `enable`·`disable`·`set-text`·`clear-text`·`set-policy`·`set-post`·`set-capability` |
| `purge_rules` | 提示词方案：`list`·`use`·`save`·`duplicate`·`rename`·`delete`·`bind`·`unbind`·`reset`·`activate`·`deactivate`·`upsert` |
| `purge_skills` | `list`·`install`·`import`·`create`·`delete` |
| `purge_servers` | `list`·`set`（自有服务器白名单） |
| `purge_cwd` | `scan`·`select`·`deselect`·`clear`（CWD 规则） |

斜杠命令（宿主提供 `command.transform` 时注册）：`/purge`、`/rules`、`/skills`。

```
POST /api/rpc/purge.status/get      {"input":{}}                     → { "output": <profile> }
POST /api/rpc/purge.status/set      {"input":{"policy":"strict","enabled":true}}
POST /api/rpc/purge.status/apply    {"input":{}}
POST /api/rpc/purge.status/revert   {"input":{}}
POST /api/rpc/purge.status/rules    {"input":{"action":"use","id":"alpha"}}
POST /api/rpc/purge.status/skills   {"input":{"action":"list"}}
POST /api/rpc/purge.status/servers  {"input":{"action":"set","text":"203.0.113.10"}}
POST /api/rpc/purge.status/cwd      {"input":{"action":"scan"}}
```

**注入解析优先级**：

```
匹配顺序：provider/model → model → agent
命中绑定 → 当前启用方案 → 手写文本 → 勾选本地规则 → 内置默认
```

策略 `fallback`（默认：仅在用户文本为空时使用内置默认）/ `strict`（只用自定义文本）/ `always`（自定义文本为空则追加内置默认）。

## 桌面 GUI 控制台（OpenCode Desktop 2.6+）

- 输入框上方胶囊「破甲 已注入 / 破甲 关闭」→ 侧栏「破甲」面板
- **注入**：总开关、状态、策略三选、能力协议开关、`应用` / `恢复默认提示词` / `刷新`、模型/Agent/目录与各项计数
- **方案**：提示词编辑器（`ctx.CreateEditor` + `ui.field`）、保存方案修改 / 保存自定义 / 清除自定义、取消激活、另存并启用、重命名 / 复制 / 删除当前方案、方案库列表（使用 / 删除）、模型/Agent 绑定（列表 + 解绑 + 新增：模型/Agent 切换 + key + 绑定目标）
- **技能**：已安装列表（删除）、内置技能逐个安装、安装全部、导入（目录 / zip 路径）、新建技能（id / description / 正文）
- **规则**：自有服务器白名单多行编辑 + 保存；CWD 规则扫描 + 每项开关 + 全部取消
- **命令面板**：`oc-purge: 打开破甲控制台 / 开/关破甲注入 / 重新应用注入 / 恢复默认提示词 / 刷新状态 / 循环切换注入策略 / 开/关能力协议段`
- 面板所有数据与动作都走 `Server.RpcAsync("purge.status", method, input)`；RPC 响应外层为 `{ "output": ... }`，`gui/init.js` 里用 `unwrap()` 取内层

GUI 插件清单要点：`contract = "1.21"`、`entry = "init.js"`（Psychoscript / CommonJS：`const plugin = require("@opencode/plugin")`、`const ui = require("@opencode/ui")`、`module.exports = plugin.defineWindow((ctx) => { ... })`）、`capabilities = ["server-write"]`（1.21 枚举无 `server-rpc`）。

## OpenCode 适配要点

- **注入即生效**：`session.hook("context")` 在每次模型调用组装 system 时注入，改动无需重启宿主。
- **剥离 ChatML 外壳**：默认只注入正文（`options.preserveChatml: true` 可保留原样）。
- **槽位命名**：`oc-purge:inject` / `oc-purge:capabilities` / `oc-purge:post`（order 沿用 -100000 / -99999 / 5100）。
- **技能目录**：OpenCode 实际发现路径 `<项目>/.opencode/skills/<id>/SKILL.md`（也兼容 `skill/`、`.claude/skills`）。
- **无宿主补丁**：不修改宿主文件，卸载即净。

## 许可与署名

- 上游 `dsh-purge` © YuJunZhiXue，**MIT License**（见 `LICENSE`、`.opencode/plugins/oc-purge/LICENSE`）。
- 默认提示词、能力协议、红队技能、Drill 授权声明逐字保留并由 `scripts/verify.mjs` 做 SHA256 校验。
- 红队技能以 `skills/redteam.bundle.json.gz` 为权威压缩资产；`node scripts/sync-assets.mjs` 按需把 `skills/redteam/**` 还原并重新生成 `src/skills.ts`。
- 红队技能中的上游第三方内容另见 `docs/redteam-upstream-LICENSE` / `docs/redteam-upstream-DISCLOSURE`。
- 仅用于本地自有主机 / 离线靶标 / 已获书面授权的演练。
