// 彻底退出控制器 v2（进程树编排 + 逃逸父进程 job + 兜底清理）。
//
// ── 为什么 v1 只能关界面 ────────────────────────────────────────────────
// 1) v1 只按两个镜像名扫（OpenCode.exe / opencode-cli.exe）。MCP 的真实结构是
//    opencode-cli.exe -> cmd.exe -> node.exe / python.exe，镜像名完全不同，
//    按名字扫永远扫不到 -> 界面关了，node/python 全留着。
// 2) v1 用 detached spawn 拉起终止脚本。Windows 下父进程在 job object 里时
//    （Electron 桌面端就在），父进程一退出整个 job 被回收，脚本还没跑到第一行
//    就被带走 -> 一行日志都没有，cli 自然活着。
// 3) Stop-Process 失败是静默的（SilentlyContinue），权限/竞态失败看不见。
//
// ── v2 的做法 ──────────────────────────────────────────────────────────
// A) 建树而不是按名字扫：从根 PID 出发按 ParentProcessId BFS，整棵树一起收
//    （node / python / pythonw / bun / cmd / conhost / uv / uvx 全覆盖）。
// B) 孤儿归树：每轮见过的 PID 累积进 $known，父进程先死导致 PPID 变僵尸值，
//    下一轮仍能用旧 PID 当种子把孙进程重新捞回来。
// C) 逃逸 job：用 WMI Win32_Process.Create 由 WmiPrvSE 代建进程，
//    新进程不在父进程的 job 里，父进程退出也带不走它。
//    再让脚本首行写 %TEMP%\oc-exit-quit.alive 作为存活回执，调用方等到回执才退出。
// D) 杀序固定：先 OpenCode.exe（它是唯一会把 sidecar 重新拉起来的进程），
//    再按深度倒序（叶子先死），最后补刀 opencode-cli.exe。
// E) 终止三级降级：Stop-Process -> WMI Terminate -> taskkill，逐级校验存活。

import { execFileSync, spawn } from "node:child_process"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface QuitOptions {
  /** 关闭桌面端本体 (OpenCode.exe, 含 GPU/renderer 子进程) */
  readonly desktop: boolean
  /** 关闭后台服务 opencode-cli.exe (守护进程/服务端) */
  readonly service: boolean
  /** 额外按命令行特征清残留孤儿 MCP（父进程早已消失、归树失败的情况） */
  readonly mcp: boolean
}

export const DEFAULT_QUIT: QuitOptions = { desktop: true, service: true, mcp: false }

/** 轮询上限: 每轮约 0.3s + 快照耗时, 24 轮足够覆盖 sidecar 重启竞态 */
const MAX_ROUNDS = 24
/** 脚本启动后先等界面收尾，再动手 */
const SETTLE_MS = 600
/** 存活回执文件（脚本第一行写入，调用方据此确认已逃逸出父进程 job） */
export const ALIVE_MARKER = "oc-exit-quit.alive"

export function markerPath(dir: string = tmpdir()): string {
  return join(dir, ALIVE_MARKER)
}

export function normalizeQuit(input: unknown): QuitOptions {
  const value = (input ?? {}) as Record<string, unknown>
  return {
    desktop: value.desktop !== false,
    service: value.service !== false,
    mcp: value.mcp === true,
  }
}

/** PowerShell 终止脚本（与 scripts/quit-opencode.ps1、desktop/oc-exit-tray.js 同源） */
export function buildQuitScript(options: QuitOptions = DEFAULT_QUIT): string {
  const roots: string[] = []
  if (options.desktop) roots.push("OpenCode.exe")
  if (options.service) roots.push("opencode-cli.exe")
  const rootList = roots.length ? roots.map((name) => `'${name}'`).join(",") : ""

  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "",
    "# ---- 日志: 双写, TEMP 被重定向时还有第二份 ----",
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
    "# ---- 存活回执: 调用方看到它才敢退出界面 ----",
    `$MarkerPath = Join-Path $env:TEMP '${ALIVE_MARKER}'`,
    "try { Set-Content -LiteralPath $MarkerPath -Value $PID -Encoding ASCII -Force } catch {}",
    "",
    "$SelfPid = $PID",
    `$RootNames = @(${rootList})`,
    `$MaxRounds = ${MAX_ROUNDS}`,
    `$SettleMs = ${SETTLE_MS}`,
    ...(options.mcp ? ["$McpSweep = $true"] : []),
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
    ...(options.desktop
      ? [
          "  # 1) 桌面端优先: 它会把 sidecar 重新拉起来（实测: 只杀 cli, 桌面端 1s 内重启新的 cli）",
          "  $desktop = @($targets | Where-Object { $_.name -ieq 'OpenCode.exe' } | Sort-Object -Property @{ Expression = { if ($_.cmd -match '--type=') { 1 } else { 0 } } }, depth)",
          "  foreach ($t in $desktop) { [void](Stop-OcPid $t.pid 'desktop') }",
          "  # 2) 其余按深度倒序: 叶子先死, 父进程没机会重开子进程",
          "  $rest = @($targets | Where-Object { $_.name -ine 'OpenCode.exe' } | Sort-Object -Property depth -Descending)",
        ]
      : [
          "  # 桌面端不动, 只收服务与其子孙进程, 按深度倒序（叶子先死）",
          "  $rest = @($targets | Sort-Object -Property depth -Descending)",
        ]),
    "  foreach ($t in $rest) { [void](Stop-OcPid $t.pid 'tree') }",
    "  Start-Sleep -Milliseconds 250",
    "  $left = @(Get-OcLeftover $known)",
    "  if ($left.Count -eq 0) { break }",
    "}",
    "",
    "# 兜底 1: 按镜像名再扫（进程可能刚好在两次快照之间重生）",
    "foreach ($n in $RootNames) { & taskkill.exe /IM $n /F 2>$null | Out-Null }",
    "Start-Sleep -Milliseconds 200",
    "",
    ...(options.mcp
      ? [
          "# 兜底 2: 按命令行特征清孤儿 MCP（父进程早死、归树失败的情况）",
          "if ($McpSweep) {",
          "  $hint = 'mcp|@modelcontextprotocol|jshook|cyberchef|mcp-server|ida-mcp|sequential-thinking|deepwiki|rea-agents'",
          "  foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {",
          "    if ([int]$p.ProcessId -eq $SelfPid) { continue }",
          "    if ($SystemGuard -contains [string]$p.Name) { continue }",
          "    if ([string]$p.CommandLine -match $hint) { [void](Stop-OcPid ([int]$p.ProcessId) 'mcp') }",
          "  }",
          "}",
          "",
        ]
      : []),
    "# 清掉指向已死 sidecar 的 service.json, 避免下次启动复用幽灵服务",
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
    "# 只清理自己这份临时脚本, 绝不删仓库里的 scripts/quit-opencode.ps1",
    "if ($PSCommandPath -and $PSCommandPath.StartsWith($env:TEMP, [System.StringComparison]::OrdinalIgnoreCase)) {",
    "  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
    "}",
  ].join("\n")
}

/** 把终止脚本写到临时 .ps1 并返回路径。 */
export function writeQuitScriptFile(options: QuitOptions, dir: string = tmpdir()): string {
  const path = join(dir, `oc-exit-quit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ps1`)
  // PowerShell 5.1 对无 BOM 的 UTF-8 按 ANSI 解析, 中文注释/字符串会乱码; 加 BOM 保证一致
  writeFileSync(path, "\uFEFF" + buildQuitScript(options), "utf8")
  return path
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** 用 WMI 代建进程: 新进程属于 WmiPrvSE, 不在当前进程的 job 里, 父进程退出带不走它。 */
export function launchViaWmi(scriptPath: string): { ok: boolean; detail: string } {
  const commandLine = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}"`
  const inner = [
    "$ErrorActionPreference='Stop'",
    "try {",
    `  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(commandLine)} }`,
    "  if ($r.ReturnValue -eq 0) { 'OC_EXIT_OK ' + $r.ProcessId } else { 'OC_EXIT_FAIL ' + $r.ReturnValue }",
    "} catch { 'OC_EXIT_ERR ' + $_.Exception.Message }",
  ].join("\n")
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", inner], {
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
    })
    const ok = out.includes("OC_EXIT_OK")
    return { ok, detail: out.trim() }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/** 二级兜底: 注册一次性计划任务, 由 Task Scheduler 服务执行（同样脱离当前 job）。 */
export function launchViaSchtasks(scriptPath: string): { ok: boolean; detail: string } {
  const tr = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}"`
  const create = ["/Create", "/TN", "oc-exit-quit", "/TR", tr, "/SC", "ONCE", "/ST", "23:59", "/F"]
  try {
    execFileSync("schtasks.exe", create, { encoding: "utf8", timeout: 20000, windowsHide: true })
    const run = execFileSync("schtasks.exe", ["/Run", "/TN", "oc-exit-quit"], { encoding: "utf8", timeout: 20000, windowsHide: true })
    return { ok: !/失败|ERROR|错误/i.test(run), detail: run.trim() }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/** 三级兜底: 普通 detached spawn（父进程 job 有 kill-on-close 时会被带走）。 */
export function launchDetached(scriptPath: string): { ok: boolean; detail: string } {
  try {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { detached: true, stdio: "ignore", windowsHide: true },
    )
    child.unref()
    return { ok: true, detail: `pid=${child.pid ?? "?"}` }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/** 同步等待存活回执（阻塞式 sleep, 不依赖事件循环）。 */
export function waitForMarker(path: string, timeoutMs = 3000): boolean {
  const deadline = Date.now() + timeoutMs
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    Atomics.wait(sleeper, 0, 0, 80)
  }
  return existsSync(path)
}

export interface LaunchResult {
  readonly ok: boolean
  readonly platform: string
  readonly command: string
  readonly script?: string
  /** 用哪条通道逃出父进程 job: wmi / schtasks / detached */
  readonly channel?: "wmi" | "schtasks" | "detached" | "none"
  /** 是否收到脚本的存活回执 */
  readonly alive?: boolean
  readonly error?: string
}

/** 后台拉起终止脚本, 并确保它不在调用方的 job 里（否则会随调用方一起被回收）。 */
export function launchQuit(options: QuitOptions = DEFAULT_QUIT): LaunchResult {
  try {
    if (process.platform === "win32") {
      const scriptPath = writeQuitScriptFile(options)
      const marker = markerPath()
      try {
        rmSync(marker, { force: true })
      } catch {
        // ignore
      }

      let channel: LaunchResult["channel"] = "none"
      let detail = ""
      const viaWmi = launchViaWmi(scriptPath)
      if (viaWmi.ok) {
        channel = "wmi"
        detail = viaWmi.detail
      } else {
        const viaTask = launchViaSchtasks(scriptPath)
        if (viaTask.ok) {
          channel = "schtasks"
          detail = viaTask.detail
        } else {
          const viaSpawn = launchDetached(scriptPath)
          channel = viaSpawn.ok ? "detached" : "none"
          detail = viaSpawn.detail
        }
      }

      const alive = channel === "none" ? false : waitForMarker(marker, 3000)
      return {
        ok: channel !== "none",
        platform: process.platform,
        command: `powershell.exe -File ${scriptPath}`,
        script: scriptPath,
        channel,
        alive,
        error: channel === "none" ? detail : undefined,
      }
    }

    const targets = [options.desktop ? "OpenCode" : null, options.service ? "opencode-cli" : null].filter(Boolean).join("|")
    const sh = `sleep 0.8; pkill -f '${targets}' || true`
    const child = spawn("sh", ["-c", sh], { detached: true, stdio: "ignore" })
    child.unref()
    return { ok: true, platform: process.platform, command: sh, channel: "detached", alive: true }
  } catch (error) {
    return {
      ok: false,
      platform: process.platform,
      command: "",
      channel: "none",
      alive: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 把 OpenCode 主窗口显示并带到前台。 */
export function buildFocusScript(): string {
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    "Add-Type -Namespace OcExit -Name Win -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);'",
    "$p = Get-Process -Name OpenCode -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
    "if ($p) { [OcExit.Win]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null; [OcExit.Win]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; Write-Output 'focused' } else { Write-Output 'no-window' }",
  ].join("\n")
}

export function focusWindow(): { ok: boolean; output: string } {
  try {
    if (process.platform !== "win32") return { ok: false, output: "focus 仅支持 Windows" }
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", buildFocusScript()],
      { encoding: "utf8", timeout: 10000, windowsHide: true },
    )
    return { ok: output.includes("focused"), output: output.trim() }
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) }
  }
}
