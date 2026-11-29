# oc-exit

**OpenCode 彻底退出（系统托盘）** — 在 **Windows 任务栏右下角通知区域**（系统托盘）为 OpenCode Desktop 增加一个托盘图标，右键菜单：

| 选项 | 行为 |
| :--- | :--- |
| **显示 OpenCode** | 显示并激活 OpenCode 主窗口 |
| **退出 OpenCode** | 结束后台服务 `opencode-cli.exe` + **全部子孙进程**（`node.exe` / `python.exe` / `cmd.exe` / `uv` …）+ 关闭界面 |

## 为什么需要它

OpenCode 桌面端右上角的 **X 只关闭界面**，后台服务/守护进程仍常驻（`~/.local/state/opencode/service.json` 对应的 `opencode-cli.exe`），它下面还挂着一整片 MCP 进程（`cmd.exe` → `node.exe` / `python.exe`）。想彻底关闭只能重启电脑或去任务管理器里一个个结束。

## v2：为什么 v1 只能关界面

v1 的实际表现是「界面关了，`opencode-cli.exe` 和一堆 `node.exe` / `python.exe` 全留着」。三个原因，都有实测依据：

1. **只按镜像名扫。** v1 只认 `OpenCode.exe` / `opencode-cli.exe`。MCP 的真实结构是
   `opencode-cli.exe` → `cmd.exe` → `node.exe` / `python.exe`，镜像名完全不同，按名字扫永远扫不到。
2. **终止脚本被父进程一起带走。** v1 用 detached spawn 拉起 PowerShell。
   `IsProcessInJob(OpenCode.exe) = True` —— 桌面端在 Windows job object 里，父进程一退出整个 job 被回收，
   脚本还没跑到第一行就没了。证据：`%TEMP%\oc-exit-quit.log` 一条记录都没有。
3. **只杀 cli 不杀桌面端 = 白杀。** 实测：cli 被杀后桌面端 1 秒内就拉起一个新的 cli（新 PID）。

### v2 的做法

| 机制 | 实现 |
| :--- | :--- |
| 建树而不是按名字扫 | 从根 PID 按 `ParentProcessId` BFS，`node`/`python`/`cmd`/`conhost`/`uv`/`uvx` 全覆盖 |
| 孤儿归树 | 每轮见过的 PID 累积进 `$known`，父进程先死（PPID 变僵尸值）也能把孙进程重新捞回来 |
| 逃出父进程 job | `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` 由 `WmiPrvSE` 代建进程；兜底 `schtasks` 一次性任务；最后才是 detached spawn |
| 存活回执 | 脚本第一行写 `%TEMP%\oc-exit-quit.alive`，主进程等到回执才 `app.exit()`；超时则主进程自己同步扫一遍 cli 树再退出 |
| 杀序 | 桌面端（主进程优先）→ 深度倒序（叶子先死）→ 补刀 `opencode-cli.exe` |
| 终止降级 | `Stop-Process -Id` → WMI `Terminate()` → `taskkill /PID`，逐级校验存活并记 `STILL-ALIVE` |
| 自保护 | 跳过自身 PID、`svchost.exe` / `WmiPrvSE.exe` / `explorer.exe` 等系统进程；只删 `%TEMP%` 下自己的临时脚本 |

日志双写：`%TEMP%\oc-exit-quit.log` 与 `%LOCALAPPDATA%\oc-exit\quit.log`。

## 结构

```
oc-exit/
├── .opencode/plugins/oc-exit/        # 服务端插件（RPC / TUI, 可选）
│   ├── src/{index,mount,rpc,processes,quit}.ts
│   └── tui.tsx                       # TUI: /exit-app
├── desktop/oc-exit-tray.js           # 主进程托盘注入片段（追加到 out/main/index.js）
├── scripts/patch-desktop.mjs · apply-desktop.ps1
├── scripts/quit-opencode.ps1         # 独立终止脚本（建树 / DryRun / 自逃逸）
├── scripts/verify.mjs · smoke.test.ts
└── README.md · LICENSE (MIT)
```

三份终止脚本（`src/quit.ts`、`desktop/oc-exit-tray.js`、`scripts/quit-opencode.ps1`）保持同源，
`verify.mjs` 会校验同一批标记片段同时出现在三处，防止修一处漏两处。

## 安装

### 1. 服务端插件（可选，提供 RPC 与 TUI `/exit-app`）

```powershell
Copy-Item -Recurse .opencode\plugins\oc-exit "$env:USERPROFILE\.config\opencode\plugins\"
```

RPC：`POST /api/rpc/exit.control/{status|focus|quit}`，`quit` 会返回实际使用的逃逸通道
（`channel: wmi|schtasks|detached`）与存活回执（`alive: true|false`）。

### 2. 托盘注入（核心，需改主进程）

**必须先完全退出 OpenCode Desktop**（含托盘），否则 `app.asar` 被占用无法写入。

```powershell
node scripts/patch-desktop.mjs --dry-run    # 先验证（不改动安装）
node scripts/patch-desktop.mjs              # 注入（备份 app.asar.oc-exit.bak）
node scripts/patch-desktop.mjs --unpatch    # 只移除本插件注入
node scripts/patch-desktop.mjs --restore    # 还原备份

# 一键（关闭→打补丁→重启）：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/apply-desktop.ps1

# 等你手动关掉 OpenCode 之后再打补丁（可以从 OpenCode 内置终端直接启动，脚本会自逃逸）：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/apply-desktop.ps1 -WaitForExit
```

注入内容：向 `out/main/index.js` 追加一段创建 `Tray` 的片段（标记 `/* oc-exit:tray:start */ … end */`，幂等），
并清理早期版本的渲染层角标注入。与其它桌面注入插件（渲染层）**互不影响**。

### 3. 立刻彻底关闭（不需要注入、不需要重启）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quit-opencode.ps1 -DryRun   # 先看会杀哪些进程
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quit-opencode.ps1           # 立即彻底关闭
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quit-opencode.ps1 -WithMcp  # 连失联的孤儿 MCP 一起收
```

在 OpenCode 内置终端里执行也没问题：脚本检测到自己的祖先进程是目标时，会用 WMI 重挂一份再动手，
避免把自己连带杀掉、后面的清理全部丢失。

## 行为与边界

- 关闭主窗口 → **收进托盘**（主进程与托盘保持存活），从托盘再「显示」或「退出」。
- 「退出 OpenCode（彻底）」通过 WMI 代建的独立脚本先关桌面端、再收整棵 cli 进程树，按 PID 精确终止并轮询复查。
- 不使用 `taskkill /T`：`/T` 按父进程树递归，脚本自身就在树里，会自杀并丢掉后续清理。
- 托盘图标取自 asar 内 `resources/icons/icon.ico`；主进程为 ESM，注入片段用动态 `import()`，不依赖压缩变量名。
- 仅 Windows 托盘（`Tray`）；桌面端自动更新会覆盖 `app.asar`，升级后重新执行注入。

## 回归校验

```powershell
bun scripts/verify.mjs
bun test scripts/smoke.test.ts
```

`verify.mjs` 覆盖：建树 / 孤儿归树 / 叶子先死 / 桌面端优先 / 三级终止降级 / WMI 逃逸 / 存活回执 /
三份脚本同源 / 独立 ps1 的 DryRun 与自逃逸 / 托盘注入语法。
