# oc-exit 独立终止脚本 v2 —— 彻底关闭 OpenCode Desktop（界面 + sidecar + 全部子进程）
#
# 用法:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quit-opencode.ps1 -DryRun
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quit-opencode.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quit-opencode.ps1 -WithMcp
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\quit-opencode.ps1 -RootNames my-build.exe
#
# v2 相比 v1 的改动（都是 v1 只关界面、留一堆进程的直接原因）:
#   1) 不再只按两个镜像名扫。v1 只认 OpenCode.exe / opencode-cli.exe，
#      而 MCP 是 opencode-cli.exe 下面 cmd.exe -> node.exe / python.exe 的孙进程，
#      镜像名完全不同 -> 永远扫不到。v2 从根 PID 出发按 ParentProcessId 做 BFS 建树，
#      整棵树一起收（node / python / pythonw / bun / cmd / uv 全部覆盖）。
#   2) 已死父进程造成的孤儿：把每轮见过的 PID 累积进 $known，下一轮用它当种子，
#      即使父进程先死、PPID 变成僵尸值，孙进程依然能被重新归树。
#   3) 终止失败不再静默：Stop-Process -> WMI Terminate -> taskkill 三级降级，逐级校验存活。
#   4) 杀序固定：先 OpenCode.exe（否则它会把 sidecar 重新拉起来）-> 深度倒序（叶子先死）
#      -> 最后补刀 opencode-cli.exe。
#   5) 从 OpenCode 内置终端运行时（脚本自身在被杀树里）自动用 WMI 重挂自己再动手，
#      避免 v1 的"脚本把自己杀掉、后面的清理全部丢失"。
#   6) 日志双写 %TEMP%\oc-exit-quit.log 与 %LOCALAPPDATA%\oc-exit\quit.log。

[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$WithMcp,
  [switch]$NoDetach,
  [string[]]$RootNames = @('OpenCode.exe', 'opencode-cli.exe'),
  [int]$MaxRounds = 24,
  [int]$SettleMs = 600
)

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

# ---------------------------------------------------------------- 日志
$LogPath = Join-Path $env:TEMP 'oc-exit-quit.log'
$LogDir = Join-Path $env:LOCALAPPDATA 'oc-exit'
$LogAlt = Join-Path $LogDir 'quit.log'
try { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null } catch {}

function Write-OcLog([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss.fff'), $Message
  Write-Host $line
  foreach ($p in @($LogPath, $LogAlt)) {
    try { Add-Content -LiteralPath $p -Value $line -Encoding UTF8 } catch {}
  }
}

$SelfPid = $PID

# 存活回执: 托盘/服务端插件看到它才敢退出界面（本脚本也可被它们拉起）
$MarkerPath = Join-Path $env:TEMP 'oc-exit-quit.alive'
if (-not $DryRun) {
  try { Set-Content -LiteralPath $MarkerPath -Value $PID -Encoding ASCII -Force } catch {}
}

# 绝不允许误杀的系统进程
$SystemGuard = @(
  'System', 'Idle', 'smss.exe', 'csrss.exe', 'wininit.exe', 'winlogon.exe', 'services.exe',
  'lsass.exe', 'svchost.exe', 'WmiPrvSE.exe', 'explorer.exe', 'dwm.exe', 'fontdrvhost.exe'
)

# ---------------------------------------------------------------- 进程树
function Test-OcRoot($proc) {
  if (-not $proc) { return $false }
  $name = [string]$proc.Name
  foreach ($n in $RootNames) {
    if ($name -ieq $n) { return $true }
  }
  $cmd = [string]$proc.CommandLine
  if ($cmd -match 'opencode-cli(\.exe)?\s+serve') { return $true }
  if ($cmd -match 'ai\.opencode\.desktop\\cli\\') { return $true }
  return $false
}

function Get-OcSnapshot {
  @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Select-Object ProcessId, ParentProcessId, Name, CommandLine)
}

# 从种子 PID 出发做 BFS，返回整棵树（含 depth，用于"叶子先死"的排序）
function Get-OcTree($Seed) {
  $all = @(Get-OcSnapshot)
  $children = @{}
  foreach ($p in $all) {
    $pp = [int]$p.ParentProcessId
    if (-not $children.ContainsKey($pp)) { $children[$pp] = New-Object System.Collections.ArrayList }
    [void]$children[$pp].Add([int]$p.ProcessId)
  }
  $depth = @{}
  $queue = New-Object System.Collections.Queue
  foreach ($s in $Seed) {
    $sid = [int]$s
    if ($sid -le 0) { continue }
    if ($depth.ContainsKey($sid)) { continue }
    $depth[$sid] = 0
    $queue.Enqueue($sid)
  }
  while ($queue.Count -gt 0) {
    $cur = [int]$queue.Dequeue()
    if (-not $children.ContainsKey($cur)) { continue }
    foreach ($cid in $children[$cur]) {
      if ($depth.ContainsKey($cid)) { continue }
      $depth[$cid] = $depth[$cur] + 1
      $queue.Enqueue($cid)
    }
  }
  $rows = @()
  foreach ($p in $all) {
    $id = [int]$p.ProcessId
    if (-not $depth.ContainsKey($id)) { continue }
    $rows += [pscustomobject]@{
      pid   = $id
      ppid  = [int]$p.ParentProcessId
      name  = [string]$p.Name
      cmd   = [string]$p.CommandLine
      depth = [int]$depth[$id]
    }
  }
  return $rows
}

function Get-OcAncestors([int]$Start) {
  $chain = @()
  $cur = $Start
  $guard = 0
  while ($cur -gt 0 -and $guard -lt 24) {
    $row = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
    if (-not $row) { break }
    $chain += [pscustomobject]@{ pid = [int]$row.ProcessId; name = [string]$row.Name; cmd = [string]$row.CommandLine }
    $cur = [int]$row.ParentProcessId
    $guard++
  }
  return $chain
}

# ---------------------------------------------------------------- 终止
function Stop-OcPid([int]$Target, [string]$Label) {
  if ($Target -le 0 -or $Target -eq $SelfPid) { return $true }
  $proc = Get-Process -Id $Target -ErrorAction SilentlyContinue
  if (-not $proc) { return $true }
  if ($SystemGuard -contains $proc.ProcessName) { return $true }

  Write-OcLog ('kill {0} {1} pid={2}' -f $Label, $proc.ProcessName, $Target)
  if ($DryRun) { return $true }

  try { Stop-Process -Id $Target -Force -ErrorAction Stop } catch {}
  Start-Sleep -Milliseconds 40
  if (Get-Process -Id $Target -ErrorAction SilentlyContinue) {
    try { (Get-CimInstance Win32_Process -Filter "ProcessId=$Target" -ErrorAction SilentlyContinue).Terminate() | Out-Null } catch {}
    Start-Sleep -Milliseconds 40
  }
  if (Get-Process -Id $Target -ErrorAction SilentlyContinue) {
    & taskkill.exe /PID $Target /F 2>$null | Out-Null
    Start-Sleep -Milliseconds 40
  }
  $alive = [bool](Get-Process -Id $Target -ErrorAction SilentlyContinue)
  if ($alive) { Write-OcLog ('STILL-ALIVE pid={0} name={1} (权限不足?)' -f $Target, $proc.ProcessName) }
  return (-not $alive)
}

function Get-OcLeftover($Known) {
  $left = @()
  foreach ($id in @($Known.Keys)) {
    $p = Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue
    if ($p) { $left += [pscustomobject]@{ pid = [int]$id; name = $p.ProcessName } }
  }
  return $left
}

# ---------------------------------------------------------------- 自逃逸
# 如果本脚本的祖先进程就是目标（典型: 在 OpenCode 内置终端里执行），
# 直接在原地动手 = 把自己连带杀掉，后面的清理全丢。改用 WMI 由服务端重挂一份再动手。
if (-not $DryRun -and -not $NoDetach) {
  $chain = @(Get-OcAncestors $SelfPid)
  $inside = $false
  foreach ($a in $chain) {
    if ($a.pid -eq $SelfPid) { continue }
    if (Test-OcRoot $a) { $inside = $true; break }
  }
  if ($inside) {
    Write-OcLog 'detected: running inside OpenCode process tree -> re-launch via WMI'
    $cmdline = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -NoDetach' -f $PSCommandPath
    if ($WithMcp) { $cmdline += ' -WithMcp' }
    try {
      $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdline }
      Write-OcLog ('re-launch return={0}' -f $r.ReturnValue)
    } catch {
      Write-OcLog ('re-launch failed: {0}' -f $_.Exception.Message)
    }
    return
  }
}

# ---------------------------------------------------------------- 主流程
Write-OcLog ('quit requested (roots={0})' -f ($RootNames -join ','))
if ($DryRun) { Write-OcLog 'dry-run: 只列目标, 不终止' }

$known = @{}
$rounds = 0

if (-not $DryRun -and $SettleMs -gt 0) { Start-Sleep -Milliseconds $SettleMs }

for ($round = 1; $round -le $MaxRounds; $round++) {
  $rounds = $round
  $all = @(Get-OcSnapshot)
  if ($all.Count -eq 0) { break }

  $roots = @()
  foreach ($p in $all) {
    if (Test-OcRoot $p) { $roots += [int]$p.ProcessId }
  }
  foreach ($r in $roots) { $known[$r] = $true }

  $seed = @($known.Keys)
  if ($seed.Count -eq 0) { break }

  $tree = @(Get-OcTree $seed)
  $targets = @()
  foreach ($t in $tree) {
    if ($t.pid -eq $SelfPid) { continue }
    if ($SystemGuard -contains $t.name) { continue }
    $known[$t.pid] = $true
    $targets += $t
  }

  if ($targets.Count -eq 0) { break }

  # 1) 先桌面端：它是唯一会把 sidecar 重新拉起来的进程
  #    主进程（命令行不含 --type=）排最前，渲染/GPU 辅助进程随后
  $desktop = @($targets | Where-Object { $_.name -ieq 'OpenCode.exe' } |
    Sort-Object -Property @{ Expression = { if ($_.cmd -match '--type=') { 1 } else { 0 } } }, depth)
  foreach ($t in $desktop) { [void](Stop-OcPid $t.pid 'desktop') }

  # 2) 其余按深度倒序：叶子（node/python）先死，父进程没有机会重开子进程
  $rest = @($targets | Where-Object { $_.name -ine 'OpenCode.exe' } | Sort-Object -Property depth -Descending)
  foreach ($t in $rest) { [void](Stop-OcPid $t.pid 'tree') }

  if ($DryRun) {
    Write-OcLog ('dry-run round {0}: {1} target(s)' -f $round, $targets.Count)
    break
  }

  Start-Sleep -Milliseconds 250

  $left = @(Get-OcLeftover $known)
  if ($left.Count -eq 0) { break }
}

if (-not $DryRun) {
  # 兜底 1: 按镜像名再扫一遍（个别进程可能刚好在两次快照之间重生）
  foreach ($n in $RootNames) {
    & taskkill.exe /IM $n /F 2>$null | Out-Null
  }
  Start-Sleep -Milliseconds 200

  # 兜底 2: -WithMcp 时按命令行特征清残留孤儿 MCP（父进程早已消失、归树失败的情况）
  if ($WithMcp) {
    $hint = 'mcp|@modelcontextprotocol|jshook|cyberchef|mcp-server|ida-mcp|sequential-thinking|deepwiki|rea-agents'
    foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
      if ([int]$p.ProcessId -eq $SelfPid) { continue }
      if ($SystemGuard -contains [string]$p.Name) { continue }
      if ([string]$p.CommandLine -match $hint) {
        [void](Stop-OcPid ([int]$p.ProcessId) 'mcp')
      }
    }
  }

  # service.json 指向已死 sidecar 时清掉，避免下次启动复用幽灵服务
  $statePath = Join-Path $env:USERPROFILE '.local\state\opencode\service.json'
  $cliAlive = @(Get-Process -Name 'opencode-cli' -ErrorAction SilentlyContinue).Count
  if ($cliAlive -eq 0 -and (Test-Path -LiteralPath $statePath)) {
    Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue
    Write-OcLog 'removed stale service.json'
  }
}

$left = @(Get-OcLeftover $known)
$leftDesktop = @($left | Where-Object { $_.name -ieq 'OpenCode' }).Count
$leftService = @($left | Where-Object { $_.name -ieq 'opencode-cli' }).Count
if ($DryRun) {
  Write-OcLog ('dry-run done; rounds={0} planned={1} (未终止任何进程)' -f $rounds, $left.Count)
  return
}
Remove-Item -LiteralPath $MarkerPath -Force -ErrorAction SilentlyContinue
Write-OcLog ('done; rounds={0} left total={1} desktop={2} service={3}' -f $rounds, $left.Count, $leftDesktop, $leftService)
foreach ($l in $left) { Write-OcLog ('  leftover {0} pid={1}' -f $l.name, $l.pid) }
