# OpenCode Plugin Workspace

统一管理在本机开发的 OpenCode 插件 —— **单一公开仓库**：https://github.com/world28afk/OpenCode-Plugin

## 插件目录

| 目录 | 说明 | 类型 |
| :--- | :--- | :--- |
| `oc-purge` | dsh-purge 破甲移植（逐模型可换提示词 + 方案库 + 绑定 + 内置红队技能 + 自有服务器白名单 + CWD 规则 + 桌面 GUI 控制台） | 服务端 + GUI 插件 |
| `oc-plugin` | OpenCode 插件开发与迁移文档 | 文档 |

已移除：`oc-exit`、`oc-deepseek-banlance`、`oc-cyberbot`、`oc-plugin-manager`；
`codex-purge` 已迁出到 https://github.com/world28afk/Codex-Plugin 。

## 常用操作

```powershell
# 1) 同步插件的目录到全局插件目录（~\.config\opencode\plugins）
powershell -NoProfile -ExecutionPolicy Bypass -File .\sync-plugins.ps1

# 2) 回归校验
bun scripts/verify.mjs     # 在 oc-purge 目录下
```

### OpenCode 2.6+（Rune 桌面）：GUI 插件

2.6.x 桌面端不再是 Electron：安装目录只有 `opencode-desktop.exe` / `opencode-desktop.dll`，
**没有 `resources\app.asar`**，所以 `scripts/patch-desktop.py` 等 asar 补丁工具只对 ≤2.5.x 有效。

GUI 插件放在 `oc-purge/.opencode/plugins/oc-purge/gui/`：

```text
gui/plugin.toml   # 清单：id / contract / entry / capabilities（2.6.3：contract <= 1.21，entry 必须是 *.js，
                  # capabilities 只能取 1.21 枚举，如 server-write，没有 server-rpc）
gui/init.js       # 窗口半部（Psychoscript / CommonJS）：require("@opencode/plugin") / require("@opencode/ui")
```

- 清单通过 `package.json` 的 `"./gui-experimental": "./gui/plugin.toml"` 暴露。
- 桌面端通过 `~\.config\opencode\node_modules\<name>` junction（指向 `..\plugins\<name>`）解析包名。
- 授权按文件 SHA-256 记录在桌面端 `opencode.sqlite` 的 `plugin_trust` 表；文件改动会重新确认。
- 调试：`opencode-desktop --plugin-dir <plugin/gui 目录> --plugin-index`（输出含清单校验错误、注册的 panel/command 等）。
- 契约 1.21 的 API 声明内嵌在 `opencode-desktop.dll` 里（`interface Ui*Props` / `interface WindowContext` 等）。
- 文档：https://opencode.ai/docs/build/plugins/gui/

### 旧版 asar 注入（≤2.5.x，仅存档）

- `scripts/patch-desktop.py` 动态发现 `oc-*/desktop/*-inject.js` 与 `*-dock.js`（当前只剩 `oc-purge/desktop/oc-purge-dock.js`，供旧版参考）。
- macOS 若重开后被系统报「已损坏」：`xattr -dr com.apple.quarantine /Applications/OpenCode.app`。

## 约定

- 每个插件自包含：`.opencode/plugins/<name>/` 为插件本体；`scripts/` 含校验与旧版桌面补丁工具；`desktop/` 为旧版注入脚本。
- 运行时安装目录始终是 `~\.config\opencode\plugins`（OpenCode 的插件发现路径），本工作区只保存源码副本；改完源码跑一次 `sync-plugins.ps1` 再同步。
- 旧版桌面注入通过 app.asar 补丁实现；2.6+ 用 GUI 插件，不再需要打补丁。
