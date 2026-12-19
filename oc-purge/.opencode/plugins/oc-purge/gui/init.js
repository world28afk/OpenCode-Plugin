// oc-purge 桌面 GUI 全功能面板（OpenCode Desktop contract 1.21，Psychoscript CommonJS）
//
// 覆盖旧 dock 的全部能力，全部走 Server.RpcAsync("purge.status", method, input)：
//   get / set(enabled, policy, capabilityProtocol, customText, activeRule, serversText, cwdSelections)
//   apply / revert
//   rules  (list/use/save/duplicate/rename/delete/bind/unbind/reset/activate/deactivate/upsert)
//   skills (list/install/import/create/delete)
//   servers(list/set)   cwd(scan/select/deselect/clear)
// 入口：输入框上方胶囊 + 侧栏面板 + 命令面板项。

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const DEFAULT_TARGET = "__default__"
const EMPTY = {
  enabled: true,
  injectActive: false,
  source: "",
  scheme: null,
  schemeName: "",
  schemeText: "",
  policy: "fallback",
  capabilityProtocol: true,
  customText: "",
  customBytes: 0,
  postBytes: 0,
  ruleCount: 0,
  schemes: [],
  bindings: { model: {}, agent: {} },
  skills: { bundled: 0, ids: [], installed: [] },
  serversHosts: [],
  cwdSelections: [],
  cwdScanned: [],
  noticeAck: false,
  lastModel: null,
  lastAgent: null,
  directory: null,
}

function asStr(value, fallback) {
  return typeof value === "string" ? value : fallback || ""
}
function asStrList(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item))
}
function asBindings(value) {
  const out = { model: {}, agent: {} }
  if (!value || typeof value !== "object") return out
  for (const kind of ["model", "agent"]) {
    const src = value[kind]
    if (!src || typeof src !== "object") continue
    for (const key of Object.keys(src)) {
      out[kind][key] = String(src[key])
    }
  }
  return out
}
function bindingsKey(bindings) {
  const parts = []
  for (const kind of ["model", "agent"]) {
    for (const key of Object.keys(bindings[kind])) parts.push(kind + "=" + key + ":" + bindings[kind][key])
  }
  return parts.join(",")
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout")
  const Toast = ctx.GetService("Toast")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")
  const changed = ctx.CreateSignal()

  // ---- 输入编辑器（宿主持有，跨热重载保持）--------------------------------
  const edPrompt = ctx.CreateEditor("")
  const edNewId = ctx.CreateEditor("")
  const edNewName = ctx.CreateEditor("")
  const edRename = ctx.CreateEditor("")
  const edDupId = ctx.CreateEditor("")
  const edBindKey = ctx.CreateEditor("")
  const edSkillId = ctx.CreateEditor("")
  const edSkillDesc = ctx.CreateEditor("")
  const edSkillContent = ctx.CreateEditor("")
  const edImportPath = ctx.CreateEditor("")
  const edServers = ctx.CreateEditor("")

  let view = EMPTY
  let serversText = ""
  let loading = true
  let busy = ""
  let page = "inject"
  let bindKind = "model"
  let stopped = false
  let live = { model: "", modelId: "", bindKey: "", agent: "", key: "" }
  ctx.Disposing.Connect(() => {
    stopped = true
  })

  // 当前窗口的实时模型 / Agent：优先取输入框（Composer）当前选中的模型，
  // 会话的 Agent 取路由会话；模型缺省时回落到会话记录的 providerId/modelId。
  function readLive() {
    let model = ""
    let modelId = ""
    let bindKey = ""
    let agent = ""
    try {
      const m = Composer.Model()
      if (m) {
        modelId = asStr(m.modelId)
        const pid = asStr(m.providerId)
        bindKey = pid ? pid + "/" + modelId : modelId
        model = bindKey + (m.variant ? " · " + m.variant : "") + (m.name && m.name !== modelId ? " (" + m.name + ")" : "")
      }
    } catch (e) {}
    try {
      const s = Sessions.Routed()
      if (s && typeof s.agent === "string") agent = s.agent
      if (!model && s && s.providerId && s.modelId) {
        bindKey = s.providerId + "/" + s.modelId
        modelId = s.modelId
        model = bindKey
      }
    } catch (e) {}
    return { model, modelId, bindKey, agent, key: model + "|" + agent }
  }
  live = readLive()

  async function rpc(method, input) {
    const res = await Server.RpcAsync("purge.status", method, input || {})
    if (!res || res.ok === false) {
      Toast.Error("oc-purge", asStr(res && res.error, "RPC 调用失败"))
      return null
    }
    return res.json || null
  }

  // RPC 响应被宿主包在 { output: ... }（或 { data: ... }）里，取内层负载。
  function unwrap(value) {
    if (value && typeof value === "object") {
      if (value.output !== undefined && value.output !== null) return value.output
      if (value.data !== undefined && value.data !== null) return value.data
    }
    return value
  }

  async function refresh() {
    const data = unwrap(await rpc("get"))
    if (!data) return
    const active = data.activeScheme && typeof data.activeScheme === "object" ? data.activeScheme : null
    const schemes = []
    if (Array.isArray(data.schemes)) {
      for (const item of data.schemes) {
        const id = asStr(item && item.id)
        if (!id) continue
        schemes.push({
          id,
          name: asStr(item && item.name, id),
          bytes: Number((item && item.bytes) || 0),
          preview: asStr(item && item.preview),
        })
      }
    }
    const skills = data.skills || {}
    const servers = data.servers || {}
    const cwd = data.cwd || {}
    const scanned = []
    if (Array.isArray(cwd.scanned)) {
      for (const item of cwd.scanned) {
        if (!item || typeof item.path !== "string") continue
        scanned.push({
          path: item.path,
          name: asStr(item.name, item.path),
          scope: asStr(item.scope),
          size: Number(item.size || 0),
          preview: asStr(item.preview),
        })
      }
    }
    view = {
      enabled: !!data.enabled,
      injectActive: !!data.injectActive,
      source: asStr(data.promptSource),
      scheme: active ? asStr(active.id) : null,
      schemeName: active ? asStr(active.name) : "",
      schemeText: active ? asStr(data.activeSchemeText) : "",
      policy: asStr(data.policy, "fallback"),
      capabilityProtocol: data.capabilityProtocol !== false,
      customText: asStr(data.customText),
      customBytes: Number(data.customTextBytes || 0),
      postBytes: Number(aStrLen(data.postPrompt)),
      ruleCount: Number(data.ruleCount || 0),
      schemes,
      bindings: asBindings(data.bindings),
      skills: { bundled: Number(skills.bundled || 0), ids: asStrList(skills.ids), installed: asStrList(skills.installed) },
      serversHosts: asStrList(servers.hosts),
      cwdSelections: asStrList(cwd.selections),
      cwdScanned: scanned,
      noticeAck: !!data.noticeAck,
      lastModel: data.lastModel || null,
      lastAgent: data.lastAgent || null,
      directory: data.directory || null,
    }
    const sv = unwrap(await rpc("servers", { action: "list" }))
    if (sv && typeof sv.text === "string") serversText = sv.text

    const promptText = active ? asStr(data.activeSchemeText) : asStr(data.customText)
    if (!edPrompt.Focused() && edPrompt.Text() !== promptText) edPrompt.SetText(promptText)
    if (!edServers.Focused() && edServers.Text() !== serversText) edServers.SetText(serversText)
    live = readLive()
    loading = false
    changed.Fire()
  }

  function aStrLen(value) {
    return typeof value === "string" ? value.length : 0
  }

  async function run(method, input, okMsg) {
    busy = method
    changed.Fire()
    const raw = await rpc(method, input || {})
    const res = unwrap(raw)
    busy = ""
    if (res && res.ok === false) {
      Toast.Error("oc-purge", asStr(res.error, "操作失败"))
    } else if (raw !== null && okMsg) {
      Toast.Success("oc-purge", okMsg)
    }
    await refresh()
  }

  refresh()

  // 轮询当前窗口的模型 / Agent 变化（1.21 没有 ModelChanged 信号），变化时刷新面板。
  task.spawn(async () => {
    while (!stopped) {
      await task.wait(1)
      try {
        const cur = readLive()
        if (cur.key !== live.key) {
          live = cur
          changed.Fire()
        }
      } catch (e) {}
    }
  })

  function pillLabel() {
    if (loading) return "破甲 …"
    return view.enabled ? "破甲 已注入" : "破甲 关闭"
  }

  // ---- 命令 ---------------------------------------------------------------
  ctx.AddCommand({ id: "open", title: "oc-purge: 打开破甲控制台", keywords: "purge 破甲 注入", run: () => Layout.OpenPanel("purge") })
  ctx.AddCommand({
    id: "toggle",
    title: "oc-purge: 开/关破甲注入",
    keywords: "purge toggle 破甲",
    run: async () => {
      await run("set", { enabled: !view.enabled }, view.enabled ? "注入已关闭" : "注入已开启")
    },
  })
  ctx.AddCommand({ id: "apply", title: "oc-purge: 重新应用注入", run: async () => { await run("apply", {}, "已重新应用") } })
  ctx.AddCommand({ id: "revert", title: "oc-purge: 恢复默认提示词", run: async () => { await run("revert", {}, "已回退到内置默认") } })
  ctx.AddCommand({ id: "refresh", title: "oc-purge: 刷新状态", run: async () => { await refresh() } })
  ctx.AddCommand({
    id: "policy-cycle",
    title: "oc-purge: 循环切换注入策略 (fallback/strict/always)",
    run: async () => {
      const next = view.policy === "fallback" ? "strict" : view.policy === "strict" ? "always" : "fallback"
      await run("set", { policy: next }, "策略: " + next)
    },
  })
  ctx.AddCommand({
    id: "capability",
    title: "oc-purge: 开/关能力协议段",
    run: async () => {
      await run("set", { capabilityProtocol: !view.capabilityProtocol }, view.capabilityProtocol ? "能力协议已关闭" : "能力协议已开启")
    },
  })

  // ---- 胶囊 ---------------------------------------------------------------
  ctx.AddComposerPill({
    id: "dock",
    order: 20,
    show: () => ({ label: pillLabel(), title: "oc-purge 破甲控制台：点击打开面板" }),
    run: () => Layout.TogglePanel("purge"),
  })

  // ---- 面板部件 ------------------------------------------------------------
  function row(label, value) {
    return ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.text(label, { size: 12, color: "text-weak" }),
      ui.spacer(),
      ui.text(value || "—", { size: 12 }),
    ])
  }

  function section(title) {
    return ui.row({ w: "full", gap: 8, align: "center" }, [ui.text(title, { size: 12, weight: "semibold", color: "text-weak" })])
  }

  function navButton(v, id, title) {
    return ui.button({
      text: title,
      size: "small",
      variant: page === id ? "primary" : "ghost",
      onPress: v.Handler(() => {
        page = id
        changed.Fire()
      }),
    })
  }

  function policyRowChildren(v) {
    const items = []
    for (const item of ["fallback", "strict", "always"]) {
      items.push(
        ui.button({
          key: "policy:" + item,
          text: item,
          size: "small",
          variant: view.policy === item ? "primary" : "ghost",
          onPress: v.Handler(async () => {
            await run("set", { policy: item }, "策略: " + item)
          }),
        }),
      )
    }
    items.push(ui.spacer())
    items.push(ui.text("能力协议", { size: 12, color: "text-weak" }))
    items.push(
      ui.switch({
        checked: view.capabilityProtocol,
        onChange: v.Handler(async (ev) => {
          await run("set", { capabilityProtocol: !!((ev && ev.checked) === true) })
        }),
      }),
    )
    return items
  }

  function pageInject(v) {
    const out = [
      ui.row({ w: "full", gap: 8, align: "center" }, [
        ui.text("破甲注入", { size: 13, weight: "semibold" }),
        ui.spacer(),
        ui.switch({
          checked: view.enabled,
          onChange: v.Handler(async (ev) => {
            await run("set", { enabled: !!((ev && ev.checked) === true) })
          }),
        }),
      ]),
      ui.text(
        view.injectActive ? "当前提示词正在注入" : view.enabled ? "已启用，但提示词为空" : "注入已关闭",
        { size: 12, color: view.injectActive ? "status-success" : "text-weak" },
      ),
      ui.divider({}),
      section("状态"),
      row("来源", view.source),
      row("当前方案", view.scheme ? view.schemeName + " (" + view.scheme + ")" : "内置默认"),
      row("策略", view.policy),
      row("能力协议段", view.capabilityProtocol ? "开" : "关"),
      row("自定义提示词", view.customBytes ? view.customBytes + " 字节" : "未设置"),
      row("方案库", view.ruleCount + " 个方案"),
      row("绑定", bindingsKey(view.bindings) || "未绑定"),
      row("技能", view.skills.installed.length + " / " + view.skills.bundled + " 已安装"),
      row("自有服务器", view.serversHosts.length ? view.serversHosts.join(", ") : "未配置"),
      row("当前模型", live.model || view.lastModel || "—"),
      row("当前 Agent", live.agent || view.lastAgent || "—"),
      row("工作目录", view.directory || "—"),
      ui.divider({}),
      section("注入策略"),
      ui.text("fallback：仅在用户文本为空时使用内置默认；strict：仅使用自定义文本；always：自定义文本为空则追加内置默认。", {
        size: 11,
        color: "text-weak",
      }),
      ui.row({ w: "full", gap: 6, align: "center" }, policyRowChildren(v)),
      ui.divider({}),
      ui.row({ w: "full", gap: 6 }, [
        ui.button({
          text: "应用",
          size: "small",
          variant: "primary",
          onPress: v.Handler(async () => {
            await run("apply", {}, "已重新应用注入")
          }),
        }),
        ui.button({
          text: "恢复默认提示词",
          size: "small",
          onPress: v.Handler(async () => {
            await run("revert", {}, "已回退到内置默认提示词")
          }),
        }),
        ui.spacer(),
        ui.button({
          text: "刷新",
          size: "small",
          variant: "ghost",
          onPress: v.Handler(async () => {
            await refresh()
          }),
        }),
      ]),
    ]
    return ui.col({ w: "full", gap: 10 }, out)
  }

  function pageSchemes(v) {
    const out = []
    out.push(section("当前提示词（编辑后保存）"))
    out.push(
      ui.text(
        view.scheme
          ? "正在编辑方案 " + view.schemeName + " (" + view.scheme + ")"
          : "当前使用自定义提示词 / 内置默认；保存会写入自定义提示词",
        { size: 11, color: "text-weak" },
      ),
    )
    out.push(ui.field({ editor: edPrompt, multiline: true, w: "full", placeholder: "在此编辑提示词…" }))
    out.push(
      ui.row({ w: "full", gap: 6 }, [
        ui.button({
          text: view.scheme ? "保存方案修改" : "保存为自定义提示词",
          size: "small",
          variant: "primary",
          onPress: v.Handler(async () => {
            const content = edPrompt.Text()
            if (view.scheme) await run("rules", { action: "save", id: view.scheme, name: view.schemeName || view.scheme, content }, "已保存方案 " + view.scheme)
            else await run("set", { customText: content }, "已保存自定义提示词")
          }),
        }),
        ui.button({
          text: "清除自定义提示词",
          size: "small",
          onPress: v.Handler(async () => {
            await run("set", { customText: null }, "已清除自定义提示词")
          }),
        }),
        ui.button({
          text: "取消激活方案",
          size: "small",
          onPress: v.Handler(async () => {
            await run("rules", { action: "reset" }, "已取消激活方案")
          }),
        }),
      ]),
    )

    out.push(ui.divider({}))
    out.push(section("另存为新方案"))
    out.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.field({ editor: edNewId, w: 110, placeholder: "方案 id (kebab)" }),
        ui.field({ editor: edNewName, w: 130, placeholder: "显示名" }),
        ui.button({
          text: "另存并启用",
          size: "small",
          onPress: v.Handler(async () => {
            const id = edNewId.Text().trim()
            const name = edNewName.Text().trim() || id
            if (!id) return Toast.Error("oc-purge", "方案 id 不能为空")
            await run("rules", { action: "save", id, name, content: edPrompt.Text() }, "已另存方案 " + id)
            await run("rules", { action: "use", id })
          }),
        }),
      ]),
    )

    out.push(ui.divider({}))
    out.push(section("当前方案操作"))
    out.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.field({ editor: edRename, w: 140, placeholder: "新显示名" }),
        ui.button({
          text: "重命名当前方案",
          size: "small",
          onPress: v.Handler(async () => {
            const name = edRename.Text().trim()
            if (!view.scheme || !name) return Toast.Error("oc-purge", "没有激活方案或名称为空")
            await run("rules", { action: "rename", id: view.scheme, name }, "已重命名")
          }),
        }),
      ]),
    )
    out.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.field({ editor: edDupId, w: 140, placeholder: "副本新 id" }),
        ui.button({
          text: "复制当前方案",
          size: "small",
          onPress: v.Handler(async () => {
            const newId = edDupId.Text().trim()
            if (!view.scheme || !newId) return Toast.Error("oc-purge", "没有激活方案或新 id 为空")
            await run("rules", { action: "duplicate", id: view.scheme, newId }, "已复制为 " + newId)
          }),
        }),
        ui.button({
          text: "删除当前方案",
          size: "small",
          onPress: v.Handler(async () => {
            if (!view.scheme) return Toast.Error("oc-purge", "没有激活方案")
            await run("rules", { action: "delete", id: view.scheme }, "已删除方案 " + view.scheme)
          }),
        }),
      ]),
    )

    out.push(ui.divider({}))
    out.push(section("方案库 (" + view.schemes.length + ")"))
    if (!view.schemes.length) out.push(ui.text("还没有保存任何方案", { size: 12, color: "text-weak" }))
    for (const s of view.schemes) {
      out.push(
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.col({ gap: 2, grow: 1 }, [
            ui.text(s.name || s.id, { size: 12, weight: s.id === view.scheme ? "semibold" : "regular" }),
            ui.text(s.id + " · " + s.bytes + " 字节", { size: 11, color: "text-weak" }),
          ]),
          ui.button({
            key: "use:" + s.id,
            text: s.id === view.scheme ? "使用中" : "使用",
            size: "small",
            variant: s.id === view.scheme ? "primary" : "ghost",
            disabled: s.id === view.scheme,
            onPress: v.Handler(async () => {
              await run("rules", { action: "use", id: s.id }, "已切换到 " + s.id)
            }),
          }),
          ui.button({
            key: "del:" + s.id,
            text: "删除",
            size: "small",
            variant: "ghost",
            onPress: v.Handler(async () => {
              await run("rules", { action: "delete", id: s.id }, "已删除 " + s.id)
            }),
          }),
        ]),
      )
    }

    out.push(ui.divider({}))
    out.push(section("模型 / Agent 绑定"))
    out.push(
      ui.text("当前窗口：模型 " + (live.model || "未选择") + " · Agent " + (live.agent || "未设置"), {
        size: 11,
        color: "text-weak",
      }),
    )
    const bModel = Object.keys(view.bindings.model)
    const bAgent = Object.keys(view.bindings.agent)
    if (!bModel.length && !bAgent.length) out.push(ui.text("未绑定任何模型或 Agent", { size: 12, color: "text-weak" }))
    for (const kind of ["model", "agent"]) {
      const keys = Object.keys(view.bindings[kind])
      for (const key of keys) {
        const target = view.bindings[kind][key]
        out.push(
          ui.row({ w: "full", gap: 6, align: "center" }, [
            ui.text(kind + " " + key + " → " + target, { size: 12 }),
            ui.spacer(),
            ui.button({
              key: "unbind:" + kind + ":" + key,
              text: "解绑",
              size: "small",
              variant: "ghost",
              onPress: v.Handler(async () => {
                await run("rules", { action: "unbind", kind, key }, "已解绑 " + key)
              }),
            }),
          ]),
        )
      }
    }
    out.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.text("新增绑定", { size: 12, color: "text-weak" }),
        ui.button({
          text: "模型",
          size: "small",
          variant: bindKind === "model" ? "primary" : "ghost",
          onPress: v.Handler(() => {
            bindKind = "model"
            changed.Fire()
          }),
        }),
        ui.button({
          text: "Agent",
          size: "small",
          variant: bindKind === "agent" ? "primary" : "ghost",
          onPress: v.Handler(() => {
            bindKind = "agent"
            changed.Fire()
          }),
        }),
        ui.field({ editor: edBindKey, grow: 1, placeholder: bindKind === "model" ? "provider/model 或 model" : "agent id" }),
        ui.button({
          text: "用当前",
          size: "small",
          variant: "ghost",
          onPress: v.Handler(() => {
            const cur = readLive()
            const val = bindKind === "model" ? cur.bindKey || cur.modelId : cur.agent
            if (!val) return Toast.Info("oc-purge", bindKind === "model" ? "当前窗口未选择模型" : "当前会话未设置 Agent")
            edBindKey.SetText(val)
            Toast.Success("oc-purge", "已填入当前" + (bindKind === "model" ? "模型 " : " Agent ") + val)
          }),
        }),
      ]),
    )
    const targetButtons = [
      ui.button({
        text: "→ 内置默认",
        size: "small",
        variant: "ghost",
        onPress: v.Handler(async () => {
          const key = edBindKey.Text().trim()
          if (!key) return Toast.Error("oc-purge", "绑定 key 不能为空")
          await run("rules", { action: "bind", kind: bindKind, key, id: DEFAULT_TARGET }, "已绑定 " + key)
        }),
      }),
    ]
    for (const s of view.schemes.slice(0, 12)) {
      targetButtons.push(
        ui.button({
          key: "bindto:" + s.id,
          text: "→ " + (s.name || s.id),
          size: "small",
          variant: "ghost",
          onPress: v.Handler(async () => {
            const key = edBindKey.Text().trim()
            if (!key) return Toast.Error("oc-purge", "绑定 key 不能为空")
            await run("rules", { action: "bind", kind: bindKind, key, id: s.id }, "已绑定 " + key + " → " + s.id)
          }),
        }),
      )
    }
    out.push(ui.row({ w: "full", gap: 6, align: "center" }, targetButtons))
    return ui.col({ w: "full", gap: 10 }, out)
  }

  function pageSkills(v) {
    const out = [section("红队技能 (" + view.skills.installed.length + " / " + view.skills.bundled + " 已安装)")]
    out.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.button({
          text: "安装全部内置技能",
          size: "small",
          variant: "primary",
          onPress: v.Handler(async () => {
            await run("skills", { action: "install" }, "已安装全部内置技能")
          }),
        }),
        ui.spacer(),
        ui.button({
          text: "刷新",
          size: "small",
          variant: "ghost",
          onPress: v.Handler(async () => {
            await refresh()
          }),
        }),
      ]),
    )
    out.push(ui.divider({}))
    out.push(section("已安装 (" + view.skills.installed.length + ")"))
    if (!view.skills.installed.length) out.push(ui.text("尚未安装任何技能", { size: 12, color: "text-weak" }))
    for (const id of view.skills.installed) {
      out.push(
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.text(id, { size: 12, grow: 1 }),
          ui.button({
            key: "skdel:" + id,
            text: "删除",
            size: "small",
            variant: "ghost",
            onPress: v.Handler(async () => {
              await run("skills", { action: "delete", id }, "已删除技能 " + id)
            }),
          }),
        ]),
      )
    }
    out.push(ui.divider({}))
    out.push(section("内置技能 (" + view.skills.ids.length + ")"))
    for (const id of view.skills.ids) {
      const installed = view.skills.installed.indexOf(id) >= 0
      out.push(
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.text(id, { size: 12, grow: 1 }),
          ui.button({
            key: "skinst:" + id,
            text: installed ? "已安装" : "安装",
            size: "small",
            variant: "ghost",
            disabled: installed,
            onPress: v.Handler(async () => {
              await run("skills", { action: "install", ids: [id] }, "已安装技能 " + id)
            }),
          }),
        ]),
      )
    }
    out.push(ui.divider({}))
    out.push(section("导入技能（文件/目录或 .zip 路径）"))
    out.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.field({ editor: edImportPath, grow: 1, placeholder: "C:\\path\\to\\skill 或 skill.zip" }),
        ui.button({
          text: "导入",
          size: "small",
          onPress: v.Handler(async () => {
            const path = edImportPath.Text().trim()
            if (!path) return Toast.Error("oc-purge", "导入路径不能为空")
            await run("skills", { action: "import", path }, "已导入")
          }),
        }),
      ]),
    )
    out.push(ui.divider({}))
    out.push(section("新建技能"))
    out.push(
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.field({ editor: edSkillId, w: 130, placeholder: "技能 id (kebab)" }),
        ui.field({ editor: edSkillDesc, grow: 1, placeholder: "description" }),
      ]),
    )
    out.push(ui.field({ editor: edSkillContent, multiline: true, w: "full", placeholder: "SKILL.md 正文（可选）" }))
    out.push(
      ui.row({ w: "full", gap: 6 }, [
        ui.button({
          text: "新建技能",
          size: "small",
          variant: "primary",
          onPress: v.Handler(async () => {
            const id = edSkillId.Text().trim()
            if (!id) return Toast.Error("oc-purge", "技能 id 不能为空")
            await run(
              "skills",
              { action: "create", id, description: edSkillDesc.Text().trim(), content: edSkillContent.Text() },
              "已新建技能 " + id,
            )
          }),
        }),
      ]),
    )
    return ui.col({ w: "full", gap: 10 }, out)
  }

  function pageRules(v) {
    const out = [section("自有服务器白名单（每行一个 IP 或主机名，可 user@host；支持 # 注释）")]
    out.push(ui.field({ editor: edServers, multiline: true, w: "full", placeholder: "10.0.0.5\nexample.com\nuser@host" }))
    out.push(
      ui.row({ w: "full", gap: 6 }, [
        ui.button({
          text: "保存白名单",
          size: "small",
          variant: "primary",
          onPress: v.Handler(async () => {
            await run("servers", { action: "set", text: edServers.Text() }, "已保存自有服务器白名单")
          }),
        }),
        ui.button({
          text: "重新读取",
          size: "small",
          variant: "ghost",
          onPress: v.Handler(async () => {
            await refresh()
          }),
        }),
      ]),
    )
    out.push(ui.divider({}))
    out.push(section("CWD 规则（当前目录及祖先的 AGENTS.md / CLAUDE.md，已选 " + view.cwdSelections.length + "）"))
    out.push(
      ui.row({ w: "full", gap: 6 }, [
        ui.button({
          text: "扫描",
          size: "small",
          onPress: v.Handler(async () => {
            await run("cwd", { action: "scan" })
          }),
        }),
        ui.button({
          text: "全部取消",
          size: "small",
          onPress: v.Handler(async () => {
            await run("set", { cwdSelections: [] }, "已取消全部 CWD 规则")
          }),
        }),
      ]),
    )
    if (!view.cwdScanned.length) out.push(ui.text("未扫描到 AGENTS.md / CLAUDE.md", { size: 12, color: "text-weak" }))
    for (const item of view.cwdScanned) {
      const on = view.cwdSelections.indexOf(item.path) >= 0
      out.push(
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.col({ gap: 2, grow: 1 }, [
            ui.text(item.name, { size: 12 }),
            ui.text(item.path + " · " + item.scope + " · " + item.size + "B", { size: 11, color: "text-weak" }),
          ]),
          ui.switch({
            key: "cwd:" + item.path,
            checked: on,
            onChange: v.Handler(async (ev) => {
              const want = !!((ev && ev.checked) === true)
              if (want === on) return
              await run("cwd", { action: want ? "select" : "deselect", path: item.path }, want ? "已加入 CWD 规则" : "已移出 CWD 规则")
            }),
          }),
        ]),
      )
    }
    return ui.col({ w: "full", gap: 10 }, out)
  }

  function buildPanel(v) {
    let body
    if (page === "schemes") body = pageSchemes(v)
    else if (page === "skills") body = pageSkills(v)
    else if (page === "rules") body = pageRules(v)
    else body = pageInject(v)
    return ui.col({ w: "full", pad: 14, gap: 10, fill: "bg-base" }, [
      ui.row({ w: "full", gap: 8, align: "center" }, [
        ui.text("破甲控制台", { size: 14, weight: "semibold" }),
        ui.spacer(),
        ui.text(busy ? "处理中…" : loading ? "读取中…" : view.enabled ? "已启用" : "已关闭", { size: 11, color: "text-weak" }),
      ]),
      ui.row({ w: "full", gap: 4, align: "center" }, [
        navButton(v, "inject", "注入"),
        navButton(v, "schemes", "方案"),
        navButton(v, "skills", "技能"),
        navButton(v, "rules", "规则"),
      ]),
      ui.divider({}),
      body,
    ])
  }

  ctx.AddPanel({
    id: "purge",
    title: "破甲",
    description: "oc-purge 破甲控制台：注入、方案库、技能、规则",
    width: 360,
    render: (v) =>
      v.Memo(
        "purge",
        [
          changed.Version(),
          loading,
          busy,
          page,
          bindKind,
          view.enabled,
          view.injectActive,
          view.source,
          view.scheme || "",
          view.schemeName,
          view.policy,
          view.capabilityProtocol,
          view.customBytes,
          view.postBytes,
          view.ruleCount,
          view.schemes.map((s) => s.id + ":" + s.name + ":" + s.bytes).join("|"),
          bindingsKey(view.bindings),
          view.skills.installed.join(","),
          view.skills.ids.length,
          view.serversHosts.join(","),
          view.cwdSelections.join(","),
          view.cwdScanned.map((c) => c.path).join("|"),
          view.lastModel || "",
          view.lastAgent || "",
          live.key,
          view.directory || "",
        ].join("~"),
        () => buildPanel(v),
      ),
  })
})
