# oc-exit 桌面端自动应用 v2：关闭 → 打补丁 → 重启
#
# 用法:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\apply-desktop.ps1
#   powershell ... -File scripts\apply-desktop.ps1 -WaitForExit        # 等你自己关掉 OpenCode 再打补丁
#   powershell ... -File scripts\apply-desktop.ps1 -NoRelaunch         # 打完不自动启动
#   powershell ... -File scripts\apply-desktop.ps1 -DelaySeconds 5     # 延迟 5 秒再开始
#
# 注意: 本脚本不要从 OpenCode 内置终端直接跑 —— 它会杀掉自己所在的进程树。
# 脚本已内置自逃逸: 检测到祖先进程是目标时，用 WMI 重挂一份再动手。
#
# 只使用本插件自己的 scripts/patch-desktop.mjs（不与其他插件注入互相影响）

[CmdletBinding()]
param(
  [switch]$WaitForExit,
  [switch]$NoRelaunch,
  [switch]$Force,
  [int]$DelaySeconds = 3,
  [int]$WaitExitSeconds = 900
)

$ErrorActionPreference = "Continue"
$log = Join-Path $env:TEMP "oc-exit-desktop.log"
function Log($m) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m"
  Write-Host $line
  $line | Add-Content -Path $log -Encoding UTF8
}

# 2.x 起安装目录是 ai.opencode.desktop；老版本是 @opencodedesktop，两处都探
$appDir = @(
  (Join-Path $env:LOCALAPPDATA "Programs\ai.opencode.desktop"),
  (Join-Path $env:LOCALAPPDATA "Programs\@opencodedesktop")
) | Where-Object { Test-Path (Join-Path $_ "OpenCode.exe") } | Select-Object -First 1

if (-not $appDir) {
  Log "ERROR: 找不到 OpenCode Desktop 安装目录"
  exit 1
}

$exe = Join-Path $appDir "OpenCode.exe"
$repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$quitScript = Join-Path $repo "scripts\quit-opencode.ps1"

# ---- 自逃逸: 从 OpenCode 内置终端跑时，先让 WMI 重挂自己 ----
if (-not $Force) {
  $chain = @()
  $cur = $PID
  for ($i = 0; $i -lt 24; $i++) {
    $row = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
    if (-not $row) { break }
    $chain += $row
    $cur = [int]$row.ParentProcessId
    if ($cur -le 0) { break }
  }
  $inside = $false
  foreach ($c in $chain) {
    if ([string]$c.Name -ieq "OpenCode.exe" -or [string]$c.Name -ieq "opencode-cli.exe") { $inside = $true; break }
  }
  if ($inside) {
    Log "detected: running inside OpenCode tree -> re-launch via WMI"
    $args2 = @("-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "-Force")
    if ($WaitForExit) { $args2 += "-WaitForExit" }
    if ($NoRelaunch) { $args2 += "-NoRelaunch" }
    $args2 += @("-DelaySeconds", "$DelaySeconds", "-WaitExitSeconds", "$WaitExitSeconds")
    try {
      $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ("powershell.exe " + ($args2 -join " ")) }
      Log "re-launch return=$($r.ReturnValue)"
    } catch {
      Log "re-launch failed: $($_.Exception.Message)"
    }
    return
  }
}

try {
  Log "start; appDir=$appDir; waitForExit=$WaitForExit; delay=${DelaySeconds}s"
  if ($DelaySeconds -gt 0) { Start-Sleep -Seconds $DelaySeconds }

  if ($WaitForExit) {
    Log "waiting for OpenCode Desktop to exit (max ${WaitExitSeconds}s)…"
    $deadline = (Get-Date).AddSeconds($WaitExitSeconds)
    while ((Get-Date) -lt $deadline) {
      $alive = @(Get-Process -Name OpenCode -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$appDir*" }).Count
      if ($alive -eq 0) { break }
      Start-Sleep -Seconds 2
    }
    $alive = @(Get-Process -Name OpenCode -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$appDir*" }).Count
    if ($alive -gt 0) {
      Log "still running after wait; falling back to forced quit"
      if (Test-Path $quitScript) {
        & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $quitScript -NoDetach -SettleMs 0 | Out-Null
      }
    }
  } else {
    Log "closing OpenCode Desktop + background service + descendants…"
    if (Test-Path $quitScript) {
      & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $quitScript -NoDetach -SettleMs 0 | Out-Null
    } else {
      Get-Process -Name OpenCode -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$appDir*" } | Stop-Process -Force -ErrorAction SilentlyContinue
      Get-Process -Name opencode-cli -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    }
  }

  # 等 asar 句柄释放（Electron 会 mmap app.asar，进程退出后可能还残留几十毫秒）
  $free = $false
  for ($i = 0; $i -lt 40; $i++) {
    $asar = Join-Path $appDir "resources\app.asar"
    try {
      $fs = [System.IO.File]::Open($asar, "Open", "ReadWrite", "None")
      $fs.Close()
      $free = $true
      break
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $free) { Log "WARN: app.asar 仍被占用，尝试强制打补丁" }

  Log "applying patch (plugin-owned patcher)…"
  Set-Location $repo
  $out = & node scripts\patch-desktop.mjs --force 2>&1 | Out-String
  $out.Trim() | ForEach-Object { Log $_ }
  if ($LASTEXITCODE -ne 0) { throw "patch-desktop.mjs 失败 (exit=$LASTEXITCODE)" }

  if ($NoRelaunch) {
    Log "OK: patched; 未自动启动（-NoRelaunch）"
    return
  }

  Log "relaunching app…"
  Start-Process $exe
  Start-Sleep -Seconds 12
  $running = @(Get-Process -Name OpenCode -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$appDir*" })
  if ($running.Count -gt 0) { Log "OK: app running (oc-exit tray applied)" } else { Log "WARN: app not detected after relaunch" }
}
catch {
  Log "ERROR: $_"
  if (-not $NoRelaunch) {
    try { Start-Process $exe; Log "attempted relaunch after error" } catch { Log "relaunch failed: $_" }
  }
}
