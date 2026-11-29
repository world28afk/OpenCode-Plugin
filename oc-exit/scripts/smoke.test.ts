// 冒烟测试 — oc-exit v2（纯逻辑 + 挂载; 不真正结束进程, 不启动终止脚本）。

import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createMount } from "../.opencode/plugins/oc-exit/src/mount"
import { classify, isDesktop, isMcpCmd, isService, type ProcInfo } from "../.opencode/plugins/oc-exit/src/processes"
import { ALIVE_MARKER, buildFocusScript, buildQuitScript, markerPath, normalizeQuit } from "../.opencode/plugins/oc-exit/src/quit"

const proc = (pid: number, name: string, cmd = ""): ProcInfo => ({ pid, ppid: 1, name, mb: 10, cmd })
const root = join(import.meta.dir, "..")

describe("processes", () => {
  test("classifies desktop / service / mcp", () => {
    expect(isDesktop("OpenCode.exe")).toBe(true)
    expect(isDesktop("opencode-cli.exe")).toBe(false)
    expect(isService("opencode-cli.exe")).toBe(true)
    expect(isService("OpenCode.exe")).toBe(false)
    expect(isMcpCmd("node C:/x/@modelcontextprotocol/server-memory")).toBe(true)
    expect(isMcpCmd("node C:/app/index.js")).toBe(false)

    const found = classify([
      proc(100, "OpenCode.exe"),
      proc(101, "opencode-cli.exe"),
      proc(102, "node.exe", "npx -y @modelcontextprotocol/server-memory"),
      proc(103, "node.exe", "some unrelated server"),
    ])
    expect(found.desktop.map((item) => item.pid)).toEqual([100])
    expect(found.service.map((item) => item.pid)).toEqual([101])
    expect(found.mcp.map((item) => item.pid)).toEqual([102])
  })
})

describe("quit", () => {
  test("normalizeQuit defaults to desktop+service, mcp off", () => {
    expect(normalizeQuit({})).toEqual({ desktop: true, service: true, mcp: false })
    expect(normalizeQuit({ desktop: false })).toEqual({ desktop: false, service: true, mcp: false })
    expect(normalizeQuit({ mcp: true })).toEqual({ desktop: true, service: true, mcp: true })
  })

  test("marker path is the shared alive receipt", () => {
    expect(ALIVE_MARKER).toBe("oc-exit-quit.alive")
    expect(markerPath("C:/tmp").endsWith("oc-exit-quit.alive")).toBe(true)
  })

  test("buildQuitScript targets both desktop and service", () => {
    const script = buildQuitScript({ desktop: true, service: true, mcp: false })
    expect(script).toContain("'OpenCode.exe'")
    expect(script).toContain("'opencode-cli.exe'")
    expect(script).not.toContain("modelcontextprotocol")
  })

  test("buildQuitScript walks the process tree instead of matching image names only", () => {
    const script = buildQuitScript({ desktop: true, service: true, mcp: false })
    // v1 的核心缺陷: 只按镜像名扫, 扫不到 cli -> cmd -> node/python 的孙进程
    expect(script).toContain("ParentProcessId")
    expect(script).toContain("function Get-OcTree")
    expect(script).toContain("$depth[$cur] + 1")
    // 孤儿归树: 累积见过的 PID 当种子
    expect(script).toContain("$known[[int]$p.ProcessId] = $true")
    expect(script).toContain("$seed = @($known.Keys)")
  })

  test("buildQuitScript kills desktop first, then leaves-first", () => {
    const script = buildQuitScript({ desktop: true, service: true, mcp: false })
    const desktopBlock = script.indexOf("$desktop = @(")
    const treeBlock = script.indexOf("$rest = @(")
    expect(desktopBlock).toBeGreaterThan(-1)
    expect(treeBlock).toBeGreaterThan(desktopBlock)
    expect(script).toContain("Sort-Object -Property depth -Descending")
    expect(script).toContain("if ($_.cmd -match '--type=') { 1 } else { 0 }")
  })

  test("buildQuitScript retries and verifies instead of tree-killing itself", () => {
    const script = buildQuitScript({ desktop: true, service: true, mcp: false })
    expect(script).toContain("for ($round = 1;")
    expect(script).toContain("Stop-Process -Id")
    expect(script).toContain(".Terminate()")
    expect(script).toContain("taskkill.exe /PID")
    expect(script).toContain("STILL-ALIVE")
    expect(script).not.toContain("taskkill /IM OpenCode.exe /T")
    expect(script).not.toContain("taskkill /IM opencode-cli.exe /T")
  })

  test("buildQuitScript writes the alive receipt and only deletes its own temp copy", () => {
    const script = buildQuitScript({ desktop: true, service: true, mcp: false })
    expect(script).toContain("oc-exit-quit.alive")
    expect(script).toContain("Set-Content -LiteralPath $MarkerPath")
    expect(script).toContain("$PSCommandPath.StartsWith($env:TEMP")
  })

  test("buildQuitScript cleans stale service.json and guards system processes", () => {
    const script = buildQuitScript({ desktop: true, service: true, mcp: false })
    expect(script).toContain("service.json")
    expect(script).toContain("$SystemGuard")
    expect(script).toContain("'svchost.exe'")
    expect(script).toContain("$Target -eq $SelfPid")
  })

  test("buildQuitScript can opt out and add mcp sweep", () => {
    const off = buildQuitScript({ desktop: false, service: true, mcp: true })
    expect(off).not.toContain("'OpenCode.exe'")
    expect(off).toContain("'opencode-cli.exe'")
    expect(off).toContain("$McpSweep = $true")
    expect(off).toContain("modelcontextprotocol")
    const noService = buildQuitScript({ desktop: true, service: false, mcp: false })
    expect(noService).toContain("'OpenCode.exe'")
    expect(noService).not.toContain("'opencode-cli.exe'")
  })

  test("focus script uses Win32 activation", () => {
    expect(buildFocusScript()).toContain("SetForegroundWindow")
  })
})

describe("三份终止脚本同源", () => {
  const quitTs = buildQuitScript({ desktop: true, service: true, mcp: false })
  const tray = readFileSync(join(root, "desktop", "oc-exit-tray.js"), "utf8")
  const ps1 = readFileSync(join(root, "scripts", "quit-opencode.ps1"), "utf8")
  const sentinels = [
    "function Get-OcTree",
    "$depth[$cur] + 1",
    "Sort-Object -Property depth -Descending",
    "STILL-ALIVE",
    "oc-exit-quit.alive",
  ]

  for (const sentinel of sentinels) {
    test(`sentinel present everywhere: ${sentinel}`, () => {
      expect(quitTs).toContain(sentinel)
      expect(tray).toContain(sentinel)
      expect(ps1).toContain(sentinel)
    })
  }

  test("tray escapes the parent job through WMI", () => {
    expect(tray).toContain("Invoke-CimMethod -ClassName Win32_Process -MethodName Create")
    expect(tray).toContain("waitMarker")
    expect(tray).toContain("buildInlineSweep")
    expect(tray).toContain("schtasks.exe")
  })

  test("standalone ps1 keeps a dry-run and re-launches itself when inside the tree", () => {
    expect(ps1).toContain("[switch]$DryRun")
    expect(ps1).toContain("[string[]]$RootNames")
    expect(ps1).toContain("function Get-OcAncestors")
    expect(ps1).toContain("re-launch via WMI")
    expect(existsSync(join(root, "scripts", "quit-opencode.ps1"))).toBe(true)
  })
})

describe("mount (fake host)", () => {
  test("registers exit.control rpc and answers status/dryRun quit", async () => {
    let definition: unknown = null
    let handlers: Record<string, (input: unknown) => Promise<unknown>> | null = null
    const disposals: string[] = []
    const ctx = {
      rpc: {
        register: async (def: unknown, fn: Record<string, (input: unknown) => Promise<unknown>>) => {
          definition = def
          handlers = fn
          return {
            dispose: async () => {
              disposals.push("rpc")
            },
          }
        },
      },
    }
    const cleanup = await createMount()(ctx as never)
    expect((definition as { id?: string })?.id).toBe("exit.control")
    expect(typeof handlers!.status).toBe("function")
    expect(typeof handlers!.quit).toBe("function")

    const status = (await handlers!.status!({})) as { plugin: string; counts: { desktop: number } }
    expect(status.plugin).toBe("oc-exit")
    expect(typeof status.counts.desktop).toBe("number")

    const dry = (await handlers!.quit!({ dryRun: true })) as { ok: boolean; dryRun: boolean; plan: { desktop: boolean } }
    expect(dry.ok).toBe(true)
    expect(dry.dryRun).toBe(true)
    expect(dry.plan.desktop).toBe(true)

    await cleanup()
    expect(disposals).toContain("rpc")
  })

  test("degrades on hosts without rpc domain", async () => {
    const cleanup = await createMount()({} as never)
    expect(typeof cleanup).toBe("function")
    await cleanup()
  })
})
