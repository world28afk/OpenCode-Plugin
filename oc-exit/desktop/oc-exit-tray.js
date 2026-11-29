/**
 * oc-exit — 桌面端托盘注入片段 v2（由 scripts/patch-desktop.mjs 追加到 out/main/index.js）。
 *
 * 作用:
 *   · 系统托盘：常驻托盘图标 + 菜单（显示 OpenCode / 退出 OpenCode）
 *   · 关闭窗口（X）→ 收进托盘，不杀进程
 *   · 「退出 OpenCode」= 桌面端本体 + 后台服务 opencode-cli.exe + 全部子孙进程一起收掉
 *
 * ── v1 为什么只能关界面（实测结论） ────────────────────────────────────
 * 1) 只按两个镜像名扫。MCP 真实结构是 opencode-cli.exe -> cmd.exe -> node.exe /
 *    python.exe，镜像名完全不同，按名字扫永远扫不到。
 * 2) 终止脚本用 detached spawn 拉起。Windows 下父进程在 job object 里
 *    （实测 OpenCode.exe IsProcessInJob = True），父进程一退出整个 job 被回收，
 *    脚本还没跑到第一行就被带走 —— %TEMP%\oc-exit-quit.log 连一条记录都没有。
 * 3) 实测只杀 cli 不杀桌面端时，桌面端 1s 内就把新的 cli 拉起来了，
 *    所以必须桌面端先死。
 *
 * ── v2 的做法 ─────────────────────────────────────────────────────────
 * A) 建树：从根 PID 按 ParentProcessId BFS，整棵树一起收（node/python/cmd/uv/...）。
 * B) 孤儿归树：累积见过的 PID，父进程先死也能把孙进程重新捞回来。
 * C) 逃逸 job：WMI Win32_Process.Create 由 WmiPrvSE 代建进程，父进程退出带不走；
 *    脚本首行写 %TEMP%\oc-exit-quit.alive 作回执，本进程等到回执才 app.exit。
 * D) 回执超时 → 主进程自己同步扫一遍 cli 树再退出（保证第一刀一定落地）。
 * E) 杀序：桌面端 → 深度倒序（叶子先死）→ 补刀 cli；三级降级 Stop-Process/WMI/taskkill。
 *
 * 说明：本文件为 ESM，使用动态 import，避免打包器把 node 内置模块内联。
 */
;(async () => {
  try {
    if (globalThis.__ocExitTrayInstalled) return
    globalThis.__ocExitTrayInstalled = true

    const electron = await import("electron")
    const cp = await import("node:child_process")
    const fs = await import("node:fs")
    const os = await import("node:os")
    const pathMod = await import("node:path")
    const { app, Tray, Menu, nativeImage, BrowserWindow } = electron

    const MARKER = "oc-exit-quit.alive"
    const MARKER_PATH = pathMod.join(os.tmpdir(), MARKER)
    let quitting = false

    const log = (message) => {
      try {
        console.info("[oc-exit]", message)
      } catch {
        // ignore
      }
      try {
        const dir = pathMod.join(app.getPath("userData"), "logs")
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(pathMod.join(dir, "oc-exit.log"), `[${new Date().toISOString()}] ${message}\n`, "utf8")
      } catch {
        // ignore
      }
    }

    // 关闭窗口 → 收进托盘（不结束进程）
    const hookWindow = (win) => {
      try {
        win.on("close", (event) => {
          if (quitting) return
          if (win.isDestroyed && win.isDestroyed()) return
          event.preventDefault()
          try {
            win.hide()
          } catch {
            // ignore
          }
        })
      } catch {
        // ignore
      }
    }
    app.on("browser-window-created", (_event, win) => hookWindow(win))
    try {
      for (const win of BrowserWindow.getAllWindows()) hookWindow(win)
    } catch {
      // ignore
    }

    // 正常退出路径 (应用菜单退出 / 系统关机 / app.quit) 必须先放行,
    // 否则 close 钩子会把窗口藏起来, 应用永远退不掉。
    app.on("before-quit", () => {
      quitting = true
    })
    // 窗口被销毁时不跟随默认行为退出: 托盘要常驻
    app.on("window-all-closed", (event) => {
      if (quitting) return
      try {
        event.preventDefault()
      } catch {
        // ignore
      }
    })

    const showWindow = () => {
      try {
        const wins = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed())
        const win = wins.find((item) => item.isVisible()) ?? wins[0]
        if (!win) return
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      } catch {
        // ignore
      }
    }

    /**
     * 与 .opencode/plugins/oc-exit/src/quit.ts、scripts/quit-opencode.ps1 同源。
     * 字符串里一律用正斜杠/转义后的反斜杠，避免模板问题。
     */
    const buildKillerScript = () =>
      [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$ProgressPreference = 'SilentlyContinue'",
        "",
        "$LogPath = Join-Path $env:TEMP 'oc-exit-quit.log'",
        "$LogDir = Join-Path $env:LOCALAPPDATA 'oc-exit'",
        "$LogAlt = Join-Path $LogDir 'quit.log'",
        "try { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null } catch {}",
        "function Write-OcLog([string]$Message) {",
        "  $line = '[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss.fff'), $Message",
        "  foreach ($p in @($LogPath, $LogAlt)) {",
        "    try { Add-Content -LiteralPath $p -Value $line -Encoding UTF8 } catch {}",
        "  }",
        "}",
        "",
        "# 存活回执: 主进程看到它才敢退出",
        `$MarkerPath = Join-Path $env:TEMP '${MARKER}'`,
        "try { Set-Content -LiteralPath $MarkerPath -Value $PID -Encoding ASCII -Force } catch {}",
        "",
        "$SelfPid = $PID",
        "$RootNames = @('OpenCode.exe','opencode-cli.exe')",
        "$McpSweep = $true",
        "$MaxRounds = 24",
        "$SettleMs = 600",
        "$SystemGuard = @('System','Idle','smss.exe','csrss.exe','wininit.exe','winlogon.exe','services.exe','lsass.exe','svchost.exe','WmiPrvSE.exe','explorer.exe','dwm.exe','fontdrvhost.exe')",
        "",
        "function Test-OcRoot($proc) {",
        "  if (-not $proc) { return $false }",
        "  $name = [string]$proc.Name",
        "  foreach ($n in $RootNames) { if ($name -ieq $n) { return $true } }",
        "  $cmd = [string]$proc.CommandLine",
        "  if ($cmd -match 'opencode-cli(\\.exe)?\\s+serve') { return $true }",
        "  if ($cmd -match 'ai\\.opencode\\.desktop\\\\cli\\\\') { return $true }",
        "  return $false",
        "}",
        "",
        "function Get-OcSnapshot {",
        "  @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, Name, CommandLine)",
        "}",
        "",
        "function Get-OcTree($Seed) {",
        "  $all = @(Get-OcSnapshot)",
        "  $children = @{}",
        "  foreach ($p in $all) {",
        "    $pp = [int]$p.ParentProcessId",
        "    if (-not $children.ContainsKey($pp)) { $children[$pp] = New-Object System.Collections.ArrayList }",
        "    [void]$children[$pp].Add([int]$p.ProcessId)",
        "  }",
        "  $depth = @{}",
        "  $queue = New-Object System.Collections.Queue",
        "  foreach ($s in $Seed) {",
        "    $sid = [int]$s",
        "    if ($sid -le 0) { continue }",
        "    if ($depth.ContainsKey($sid)) { continue }",
        "    $depth[$sid] = 0",
        "    $queue.Enqueue($sid)",
        "  }",
        "  while ($queue.Count -gt 0) {",
        "    $cur = [int]$queue.Dequeue()",
        "    if (-not $children.ContainsKey($cur)) { continue }",
        "    foreach ($cid in $children[$cur]) {",
        "      if ($depth.ContainsKey($cid)) { continue }",
        "      $depth[$cid] = $depth[$cur] + 1",
        "      $queue.Enqueue($cid)",
        "    }",
        "  }",
        "  $rows = @()",
        "  foreach ($p in $all) {",
        "    $id = [int]$p.ProcessId",
        "    if (-not $depth.ContainsKey($id)) { continue }",
        "    $rows += [pscustomobject]@{ pid = $id; ppid = [int]$p.ParentProcessId; name = [string]$p.Name; cmd = [string]$p.CommandLine; depth = [int]$depth[$id] }",
        "  }",
        "  return $rows",
        "}",
        "",
        "function Stop-OcPid([int]$Target, [string]$Label) {",
        "  if ($Target -le 0 -or $Target -eq $SelfPid) { return $true }",
        "  $proc = Get-Process -Id $Target -ErrorAction SilentlyContinue",
        "  if (-not $proc) { return $true }",
        "  if ($SystemGuard -contains $proc.ProcessName) { return $true }",
        "  Write-OcLog ('kill {0} {1} pid={2}' -f $Label, $proc.ProcessName, $Target)",
        "  try { Stop-Process -Id $Target -Force -ErrorAction Stop } catch {}",
        "  Start-Sleep -Milliseconds 40",
        "  if (Get-Process -Id $Target -ErrorAction SilentlyContinue) {",
        "    try { (Get-CimInstance Win32_Process -Filter \"ProcessId=$Target\" -ErrorAction SilentlyContinue).Terminate() | Out-Null } catch {}",
        "    Start-Sleep -Milliseconds 40",
        "  }",
        "  if (Get-Process -Id $Target -ErrorAction SilentlyContinue) {",
        "    & taskkill.exe /PID $Target /F 2>$null | Out-Null",
        "    Start-Sleep -Milliseconds 40",
        "  }",
        "  $alive = [bool](Get-Process -Id $Target -ErrorAction SilentlyContinue)",
        "  if ($alive) { Write-OcLog ('STILL-ALIVE pid={0} name={1}' -f $Target, $proc.ProcessName) }",
        "  return (-not $alive)",
        "}",
        "",
        "function Get-OcLeftover($Known) {",
        "  $left = @()",
        "  foreach ($id in @($Known.Keys)) {",
        "    $p = Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue",
        "    if ($p) { $left += [pscustomobject]@{ pid = [int]$id; name = $p.ProcessName } }",
        "  }",
        "  return $left",
        "}",
        "",
        "Write-OcLog ('quit helper started pid={0}' -f $SelfPid)",
        "if ($SettleMs -gt 0) { Start-Sleep -Milliseconds $SettleMs }",
        "",
        "$known = @{}",
        "$rounds = 0",
        "for ($round = 1; $round -le $MaxRounds; $round++) {",
        "  $rounds = $round",
        "  $all = @(Get-OcSnapshot)",
        "  if ($all.Count -eq 0) { break }",
        "  foreach ($p in $all) { if (Test-OcRoot $p) { $known[[int]$p.ProcessId] = $true } }",
        "  $seed = @($known.Keys)",
        "  if ($seed.Count -eq 0) { break }",
        "  $tree = @(Get-OcTree $seed)",
        "  $targets = @()",
        "  foreach ($t in $tree) {",
        "    if ($t.pid -eq $SelfPid) { continue }",
        "    if ($SystemGuard -contains $t.name) { continue }",
        "    $known[$t.pid] = $true",
        "    $targets += $t",
        "  }",
        "  if ($targets.Count -eq 0) { break }",
        "  $desktop = @($targets | Where-Object { $_.name -ieq 'OpenCode.exe' } | Sort-Object -Property @{ Expression = { if ($_.cmd -match '--type=') { 1 } else { 0 } } }, depth)",
        "  foreach ($t in $desktop) { [void](Stop-OcPid $t.pid 'desktop') }",
        "  $rest = @($targets | Where-Object { $_.name -ine 'OpenCode.exe' } | Sort-Object -Property depth -Descending)",
        "  foreach ($t in $rest) { [void](Stop-OcPid $t.pid 'tree') }",
        "  Start-Sleep -Milliseconds 250",
        "  $left = @(Get-OcLeftover $known)",
        "  if ($left.Count -eq 0) { break }",
        "}",
        "",
        "foreach ($n in $RootNames) { & taskkill.exe /IM $n /F 2>$null | Out-Null }",
        "Start-Sleep -Milliseconds 200",
        "",
        "if ($McpSweep) {",
        "  $hint = 'mcp|@modelcontextprotocol|jshook|cyberchef|mcp-server|ida-mcp|sequential-thinking|deepwiki|rea-agents'",
        "  foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {",
        "    if ([int]$p.ProcessId -eq $SelfPid) { continue }",
        "    if ($SystemGuard -contains [string]$p.Name) { continue }",
        "    if ([string]$p.CommandLine -match $hint) { [void](Stop-OcPid ([int]$p.ProcessId) 'mcp') }",
        "  }",
        "}",
        "",
        "$statePath = Join-Path $env:USERPROFILE '.local\\state\\opencode\\service.json'",
        "$cliAlive = @(Get-Process -Name 'opencode-cli' -ErrorAction SilentlyContinue).Count",
        "if ($cliAlive -eq 0 -and (Test-Path -LiteralPath $statePath)) {",
        "  Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue",
        "  Write-OcLog 'removed stale service.json'",
        "}",
        "",
        "$left = @(Get-OcLeftover $known)",
        "$leftDesktop = @($left | Where-Object { $_.name -ieq 'OpenCode' }).Count",
        "$leftService = @($left | Where-Object { $_.name -ieq 'opencode-cli' }).Count",
        "Write-OcLog ('done; rounds={0} left total={1} desktop={2} service={3}' -f $rounds, $left.Count, $leftDesktop, $leftService)",
        "foreach ($l in $left) { Write-OcLog ('  leftover {0} pid={1}' -f $l.name, $l.pid) }",
        "",
        "Remove-Item -LiteralPath $MarkerPath -Force -ErrorAction SilentlyContinue",
        "& schtasks.exe /Delete /TN 'oc-exit-quit' /F 2>$null | Out-Null",
        "if ($PSCommandPath -and $PSCommandPath.StartsWith($env:TEMP, [System.StringComparison]::OrdinalIgnoreCase)) {",
        "  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
        "}",
      ].join("\n")

    /**
     * 回执超时时的同步兜底：主进程自己把 cli 树收掉再退出。
     * 刻意不杀 OpenCode.exe —— 那是本进程，交给 app.exit 正常退出。
     */
    const buildInlineSweep = () =>
      [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$roots = @()",
        "foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {",
        "  if ($p.Name -ieq 'opencode-cli.exe') { $roots += [int]$p.ProcessId; continue }",
        "  $c = [string]$p.CommandLine",
        "  if ($c -match 'opencode-cli(\\.exe)?\\s+serve') { $roots += [int]$p.ProcessId }",
        "}",
        "if ($roots.Count -eq 0) { 'OC_EXIT_SWEEP none'; return }",
        "$all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, Name)",
        "$children = @{}",
        "foreach ($p in $all) {",
        "  $pp = [int]$p.ParentProcessId",
        "  if (-not $children.ContainsKey($pp)) { $children[$pp] = New-Object System.Collections.ArrayList }",
        "  [void]$children[$pp].Add([int]$p.ProcessId)",
        "}",
        "$depth = @{}",
        "$queue = New-Object System.Collections.Queue",
        "foreach ($s in $roots) { $depth[[int]$s] = 0; $queue.Enqueue([int]$s) }",
        "while ($queue.Count -gt 0) {",
        "  $cur = [int]$queue.Dequeue()",
        "  if (-not $children.ContainsKey($cur)) { continue }",
        "  foreach ($cid in $children[$cur]) { if (-not $depth.ContainsKey($cid)) { $depth[$cid] = $depth[$cur] + 1; $queue.Enqueue($cid) } }",
        "}",
        "$order = @($depth.Keys | Sort-Object -Property @{ Expression = { $depth[$_] } } -Descending)",
        "$killed = 0",
        "foreach ($id in $order) {",
        "  if (-not (Get-Process -Id $id -ErrorAction SilentlyContinue)) { continue }",
        "  try { Stop-Process -Id $id -Force -ErrorAction Stop } catch { try { (Get-CimInstance Win32_Process -Filter \"ProcessId=$id\").Terminate() | Out-Null } catch { & taskkill.exe /PID $id /F 2>$null | Out-Null } }",
        "  $killed++",
        "}",
        "'OC_EXIT_SWEEP ' + $killed",
      ].join("\n")

    const sleepSync = (ms) => {
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
      } catch {
        // ignore
      }
    }

    const waitMarker = (timeoutMs) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try {
          if (fs.existsSync(MARKER_PATH)) return true
        } catch {
          // ignore
        }
        sleepSync(80)
      }
      try {
        return fs.existsSync(MARKER_PATH)
      } catch {
        return false
      }
    }

    const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`

    /** WMI 代建进程：新进程归 WmiPrvSE，不在本进程的 job 里，本进程退出带不走它。 */
    const launchViaWmi = (scriptPath) => {
      const commandLine = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}"`
      const inner = [
        "$ErrorActionPreference='Stop'",
        "try {",
        `  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(commandLine)} }`,
        "  if ($r.ReturnValue -eq 0) { 'OC_EXIT_OK ' + $r.ProcessId } else { 'OC_EXIT_FAIL ' + $r.ReturnValue }",
        "} catch { 'OC_EXIT_ERR ' + $_.Exception.Message }",
      ].join("\n")
      try {
        const out = cp.execFileSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", inner],
          { encoding: "utf8", timeout: 20000, windowsHide: true },
        )
        return { ok: out.includes("OC_EXIT_OK"), detail: String(out).trim() }
      } catch (error) {
        return { ok: false, detail: error && error.message ? error.message : String(error) }
      }
    }

    const launchViaSchtasks = (scriptPath) => {
      const tr = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}"`
      try {
        cp.execFileSync("schtasks.exe", ["/Create", "/TN", "oc-exit-quit", "/TR", tr, "/SC", "ONCE", "/ST", "23:59", "/F"], {
          encoding: "utf8",
          timeout: 20000,
          windowsHide: true,
        })
        const out = cp.execFileSync("schtasks.exe", ["/Run", "/TN", "oc-exit-quit"], { encoding: "utf8", timeout: 20000, windowsHide: true })
        return { ok: !/失败|ERROR|错误/i.test(out), detail: String(out).trim() }
      } catch (error) {
        return { ok: false, detail: error && error.message ? error.message : String(error) }
      }
    }

    const launchDetached = (scriptPath) => {
      try {
        const child = cp.spawn(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
          { detached: true, stdio: "ignore", windowsHide: true },
        )
        child.unref()
        return { ok: true, detail: `pid=${child.pid ?? "?"}` }
      } catch (error) {
        return { ok: false, detail: error && error.message ? error.message : String(error) }
      }
    }

    const exitApp = (code) => {
      try {
        app.exit(code)
      } catch {
        try {
          process.exit(code)
        } catch {
          // ignore
        }
      }
    }

    /** 立刻彻底退出：界面 + cli + 全部子孙进程。 */
    const quitAll = async (reason = "tray") => {
      if (quitting) return
      quitting = true
      log(`quit requested (${reason})`)

      try {
        fs.rmSync(MARKER_PATH, { force: true })
      } catch {
        // ignore
      }

      let scriptPath = ""
      let channel = "none"
      try {
        scriptPath = pathMod.join(os.tmpdir(), `oc-exit-quit-${Date.now()}.ps1`)
        // PowerShell 5.1 对无 BOM 的 UTF-8 按 ANSI 解析，加 BOM 保证中文不乱码
        fs.writeFileSync(scriptPath, "\uFEFF" + buildKillerScript(), "utf8")

        const viaWmi = launchViaWmi(scriptPath)
        if (viaWmi.ok) {
          channel = "wmi"
        } else {
          log(`wmi launch failed: ${viaWmi.detail}`)
          const viaTask = launchViaSchtasks(scriptPath)
          if (viaTask.ok) {
            channel = "schtasks"
          } else {
            log(`schtasks launch failed: ${viaTask.detail}`)
            const viaSpawn = launchDetached(scriptPath)
            channel = viaSpawn.ok ? "detached" : "none"
            if (!viaSpawn.ok) log(`detached launch failed: ${viaSpawn.detail}`)
          }
        }
      } catch (error) {
        log(`failed to prepare quit helper: ${error && error.message ? error.message : String(error)}`)
      }

      const alive = channel === "none" ? false : waitMarker(3000)
      log(`quit helper channel=${channel} alive=${alive}${scriptPath ? ` script=${scriptPath}` : ""}`)

      // 回执超时 = 脚本没跑起来（多半被父进程 job 带走了）。
      // 这时主进程自己同步扫一遍 cli 树，保证第一刀一定落地。
      if (!alive) {
        try {
          const sweepPath = pathMod.join(os.tmpdir(), `oc-exit-sweep-${Date.now()}.ps1`)
          fs.writeFileSync(sweepPath, "\uFEFF" + buildInlineSweep(), "utf8")
          const out = cp.execFileSync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", sweepPath],
            { encoding: "utf8", timeout: 60000, windowsHide: true },
          )
          log(`inline sweep: ${String(out).trim()}`)
          try {
            fs.rmSync(sweepPath, { force: true })
          } catch {
            // ignore
          }
        } catch (error) {
          log(`inline sweep failed: ${error && error.message ? error.message : String(error)}`)
        }
      }

      exitApp(0)
    }

    const resolveIcon = () => {
      const candidates = []
      try {
        const appPath = app.getAppPath()
        candidates.push(pathMod.join(appPath, "resources", "icons", "icon.ico"))
        candidates.push(pathMod.join(appPath, "resources", "icons", "32x32.png"))
        candidates.push(pathMod.join(appPath, "out", "renderer", "favicon.ico"))
        candidates.push(pathMod.join(appPath, "out", "renderer", "favicon-v3.ico"))
        candidates.push(pathMod.join(appPath, "out", "renderer", "web-app-manifest-192x192.png"))
        candidates.push(pathMod.join(appPath, "out", "renderer", "favicon-96x96.png"))
      } catch {
        // ignore
      }
      try {
        candidates.push(pathMod.join(process.resourcesPath, "icons", "icon.ico"))
        candidates.push(pathMod.join(process.resourcesPath, "icon.ico"))
        candidates.push(pathMod.join(process.resourcesPath, "..", "icon.ico"))
      } catch {
        // ignore
      }
      try {
        const exeIcon = app.getPath("exe")
        if (exeIcon) candidates.push(exeIcon)
      } catch {
        // ignore
      }
      for (const candidate of candidates) {
        try {
          const image = nativeImage.createFromPath(candidate)
          if (image.isEmpty()) continue
          const sized = image.resize({ width: 16, height: 16 })
          if (!sized.isEmpty()) return sized
          return image
        } catch {
          // try next
        }
      }
      return nativeImage.createEmpty()
    }

    await app.whenReady()

    const icon = resolveIcon()
    const tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon)
    tray.setToolTip("OpenCode")
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "显示 OpenCode", click: showWindow },
        { type: "separator" },
        { label: "退出 OpenCode", click: () => void quitAll("menu") },
      ]),
    )
    tray.on("click", showWindow)
    tray.on("double-click", showWindow)
    globalThis.__ocExitTray = { tray, showWindow, quitAll }
    log(`tray installed iconEmpty=${icon.isEmpty()}`)
  } catch (error) {
    try {
      console.error("[oc-exit] tray injection failed:", error)
    } catch {
      // ignore
    }
  }
})()
