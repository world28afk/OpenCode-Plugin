#!/usr/bin/env node
// 确定性回归校验 — oc-exit。
//
//   bun scripts/verify.mjs

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pluginRoot = join(root, ".opencode", "plugins", "oc-exit")
const runningUnderBun = typeof globalThis.Bun !== "undefined"

const quoteForShell = (value) => (/[\s"&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value)

function bunCommand() {
  if (runningUnderBun) return process.execPath
  const probe = spawnSync("bun --version", { encoding: "utf8", shell: true })
  return probe.status === 0 ? "bun" : null
}
const bun = bunCommand()

function runBun(args) {
  if (runningUnderBun) return spawnSync(process.execPath, args, { encoding: "utf8", cwd: root })
  return spawnSync(["bun", ...args].map(quoteForShell).join(" "), { encoding: "utf8", cwd: root, shell: true })
}

if (!runningUnderBun && bun) {
  const child = runBun([fileURLToPath(import.meta.url)])
  process.stdout.write(child.stdout ?? "")
  process.stderr.write(child.stderr ?? "")
  process.exit(child.status ?? 1)
}

let failures = 0
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`)
  if (!ok) failures += 1
}

for (const relative of [
  "package.json",
  "index.ts",
  "tui.tsx",
  "src/index.ts",
  "src/mount.ts",
  "src/rpc.ts",
  "src/processes.ts",
  "src/quit.ts",
]) {
  check(`plugin ${relative}`, existsSync(join(pluginRoot, relative)))
}
check("LICENSE (MIT)", existsSync(join(root, "LICENSE")))
check("desktop tray", existsSync(join(root, "desktop", "oc-exit-tray.js")))

const rpc = readFileSync(join(pluginRoot, "src", "rpc.ts"), "utf8")
check("rpc id exit.control", rpc.includes('"exit.control"'))
check("rpc has status/focus/quit", rpc.includes("status:") && rpc.includes("focus:") && rpc.includes("quit:"))

const quit = readFileSync(join(pluginRoot, "src", "quit.ts"), "utf8")
check("quit targets desktop", quit.includes("OpenCode.exe"))
check("quit targets service", quit.includes("opencode-cli.exe"))
check("quit kills by pid (no tree-kill)", quit.includes("Stop-Process -Id") && !quit.includes("taskkill /IM OpenCode.exe /T"))
check("quit retries until clean", quit.includes("for ($round = 1;"))
check("quit cleans stale service.json", quit.includes("service.json"))
check("quit writes script with BOM", quit.includes('"\\uFEFF"'))
check("focus uses SetForegroundWindow", quit.includes("SetForegroundWindow"))
// v2: 必须建树, 否则 cli -> cmd -> node/python 的孙进程永远扫不到
check("quit walks process tree", quit.includes("function Get-OcTree") && quit.includes("ParentProcessId"))
check("quit re-adopts orphans", quit.includes("$known[[int]$p.ProcessId] = $true"))
check("quit kills leaves first", quit.includes("Sort-Object -Property depth -Descending"))
check("quit kills desktop first", quit.indexOf("$desktop = @(") < quit.indexOf("$rest = @(") && quit.indexOf("$desktop = @(") > -1)
check("quit degrades terminate path", quit.includes(".Terminate()") && quit.includes("taskkill.exe /PID"))
// v2: 必须逃出父进程 job, 否则脚本随界面一起被回收（v1 的实际死因）
check("quit escapes parent job via WMI", quit.includes("Invoke-CimMethod -ClassName Win32_Process -MethodName Create"))
check("quit has schtasks fallback", quit.includes("launchViaSchtasks") && quit.includes("schtasks.exe"))
check("quit verifies alive receipt", quit.includes("waitForMarker") && quit.includes("oc-exit-quit.alive"))
check("quit never deletes repo script", quit.includes("$PSCommandPath.StartsWith($env:TEMP"))

const mount = readFileSync(join(pluginRoot, "src", "mount.ts"), "utf8")
check("mount registers rpc", mount.includes("ctx.rpc.register") && mount.includes("ExitControl"))

const tray = readFileSync(join(root, "desktop", "oc-exit-tray.js"), "utf8")
check("tray uses Tray/Menu", tray.includes("new Tray(") && tray.includes("Menu.buildFromTemplate"))
check("tray has 显示/退出 menu", tray.includes("显示 OpenCode") && tray.includes("退出 OpenCode"))
check("tray hides window on close", tray.includes('"close"') && tray.includes("preventDefault") && tray.includes("hide()"))
check("tray quit kills opencode-cli", tray.includes("opencode-cli.exe") && tray.includes("Stop-Process -Id"))
check("tray quit avoids tree-kill", !tray.includes("taskkill /IM opencode-cli.exe /T"))
check("tray walks process tree", tray.includes("function Get-OcTree") && tray.includes("ParentProcessId"))
check("tray escapes parent job via WMI", tray.includes("Invoke-CimMethod -ClassName Win32_Process -MethodName Create"))
check("tray waits for alive receipt", tray.includes("waitMarker") && tray.includes("oc-exit-quit.alive"))
check("tray has inline fallback sweep", tray.includes("buildInlineSweep") && tray.includes("execFileSync"))
check("tray writes helper script", tray.includes("oc-exit-quit-") && tray.includes("writeFileSync"))
check("tray syntax (node --check)", spawnSync("node", ["--check", join(root, "desktop", "oc-exit-tray.js")], { encoding: "utf8" }).status === 0)

// 三份终止脚本必须同源（quit.ts / 托盘注入 / 独立 ps1），否则修一处漏两处
const ps1 = readFileSync(join(root, "scripts", "quit-opencode.ps1"), "utf8")
for (const sentinel of ["function Get-OcTree", "$depth[$cur] + 1", "Sort-Object -Property depth -Descending", "STILL-ALIVE", "oc-exit-quit.alive"]) {
  check(`同源片段: ${sentinel}`, quit.includes(sentinel) && tray.includes(sentinel) && ps1.includes(sentinel))
}
check("standalone ps1 dry-run", ps1.includes("[switch]$DryRun"))
check("standalone ps1 root override", ps1.includes("[string[]]$RootNames"))
check("standalone ps1 self-detach", ps1.includes("function Get-OcAncestors") && ps1.includes("re-launch via WMI"))
check("standalone ps1 has BOM", readFileSync(join(root, "scripts", "quit-opencode.ps1"))[0] === 0xef)

const patch = readFileSync(join(root, "scripts", "patch-desktop.mjs"), "utf8")
check("patcher targets main process", patch.includes("oc-exit:tray:start") && patch.includes("pkg.main"))
check("patcher cleans legacy renderer inject", patch.includes("oc-exit-inject.js"))
check("patcher detects 2.x install dir", patch.includes("ai.opencode.desktop"))
check("standalone quit script", existsSync(join(root, "scripts", "quit-opencode.ps1")))
check("standalone quit cmd wrapper", existsSync(join(root, "scripts", "quit-opencode.cmd")))
check("patcher atomic replace", patch.includes("renameSync") && patch.includes(".oc-exit.tmp"))

if (!bun) {
  console.log("WARN  bun not found — skipped build/smoke")
} else {
  const externals = ["@opencode/plugin", "@opencode/plugin/tui", "solid-js", "@opentui/solid"]
  for (const [entry, label] of [
    ["src/index.ts", "server"],
    ["tui.tsx", "tui"],
  ]) {
    const outfile = join(tmpdir(), `oc-exit-${label}.mjs`)
    const buildArgs = ["build", join(pluginRoot, entry), "--target=node", "--format=esm", "--outfile", outfile]
    for (const external of externals) buildArgs.push("--external", external)
    const result = runBun(buildArgs)
    check(`bun build ${entry}`, result.status === 0, result.status === 0 ? "" : (result.stderr || "").trim().split("\n").pop() ?? "")
  }

  const test = runBun(["test", join(root, "scripts", "smoke.test.ts")])
  const summary = (test.stdout || "").split("\n").filter((line) => /pass|fail/i.test(line)).slice(0, 2).join(" | ")
  check("bun test scripts/smoke.test.ts", test.status === 0, test.status === 0 ? summary : `${summary} ${(test.stderr || "").trim().split("\n").pop() ?? ""}`)
}

console.log("")
console.log(`summary: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
