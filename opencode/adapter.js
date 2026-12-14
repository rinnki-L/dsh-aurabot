// Aurabot → OpenChamber 适配层
//
// 把 OpenCode 插件 ctx 包装成 DSH(Cordis) 风格的宿主 ctx，
// 让 src/host.js 原封不动地跑起来。「大脑」交给 OpenCode session：
// 每个 QQ 会话 → 一个 OpenCode session，回复从 session 的 assistant 消息里取。

import http from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_JS = join(ROOT, 'client', 'client.js')

const asText = (v) => {
  if (typeof v === 'string') return v
  if (v == null) return ''
  try { return JSON.stringify(v) } catch { return String(v) }
}

function assistantTextFrom(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const info = m?.info || m
    const role = info?.role || m?.role || m?.type
    if (role !== 'assistant' && role !== 'model') continue
    const parts = m?.content || info?.content || m?.parts || info?.parts
    let text = ''
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (typeof p === 'string') text += p
        else if (p?.type === 'text' || p?.type === 'output_text') {
          text += p.text ?? p.value ?? p.content ?? ''
        }
      }
    } else if (typeof parts === 'string') text = parts
    if (!text && typeof m?.text === 'string') text = m.text
    if (text.trim()) return String(text).trim()
  }
  return ''
}

export function createDshAdapter(oc, options = {}) {
  const disposers = []
  const listeners = new Map()
  const routes = new Map()
  const variables = new Map()
  const agents = new Map()
  const workspaces = []
  const provided = new Map()
  const services = new Map()
  const registeredTools = new Map()
  const panelPort = Number(options.panelPort) || 37621
  let server = null

  const emit = (name, ...args) => {
    for (const fn of [...(listeners.get(name) || [])]) {
      try { fn(...args) } catch (error) { console.error(`[aurabot] event ${name}:`, error) }
    }
  }
  const log = {
    info: (...a) => console.info('[aurabot]', ...a),
    warn: (...a) => console.warn('[aurabot]', ...a),
    error: (...a) => console.error('[aurabot]', ...a),
    debug: () => {},
  }

  // ---------- 会话 / agent ----------
  function makeSession(id) {
    const events = []
    return { id, append: (type, data) => events.push({ type, data }), events }
  }

  function makeAgent(sessionId, preset) {
    const tools = new Map()
    const contexts = new Map()
    const restrictions = new Map()
    const session = makeSession(sessionId)
    let turn = 0
    let chain = Promise.resolve()
    let ocSessionId = null

    const agent = {
      id: sessionId,
      preset,
      session,
      tools,
      contexts,
      events: session.events,
      denied: new Set(),
      guestLocked: 0,
      steered: [],
      get ocSessionId() { return ocSessionId },
      set ocSessionId(v) { ocSessionId = v },
      ctx: {
        tools: {
          register(t) {
            if (!t || !t.name) return () => {}
            if (tools.has(t.name)) throw new Error(`tool "${t.name}" 已注册`)
            tools.set(t.name, t)
            registerOpenCodeTool(t, agent)
            let active = true
            return () => {
              if (active && tools.get(t.name) === t) tools.delete(t.name)
              active = false
            }
          },
          restrict({ deny = [], allow } = {}) {
            if (allow !== undefined) {
              agent.guestLocked++
              let open = true
              return () => { if (open) { open = false; agent.guestLocked-- } }
            }
            const names = [...new Set(deny)]
            for (const n of names) {
              restrictions.set(n, (restrictions.get(n) || 0) + 1)
              agent.denied.add(n)
            }
            let active = true
            return () => {
              if (!active) return
              active = false
              for (const n of names) {
                const c = (restrictions.get(n) || 0) - 1
                if (c) restrictions.set(n, c)
                else { restrictions.delete(n); agent.denied.delete(n) }
              }
            }
          },
        },
        systemPrompt: {
          context(c) {
            if (!c || !c.name) return () => {}
            if (contexts.has(c.name)) throw new Error(`prompt context "${c.name}" 已注册`)
            contexts.set(c.name, c)
            let active = true
            return () => { if (active && contexts.get(c.name) === c) contexts.delete(c.name); active = false }
          },
        },
      },
      steer(msg) {
        agent.steered.push(msg)
        return agent.followup(msg)
      },
      followup(msg) {
        chain = chain.then(() => runTurn(agent, msg)).catch((error) => {
          log.error('turn failed:', error?.message || error)
        })
        return chain
      },
    }
    agents.set(sessionId, agent)
    return agent
  }

  function registerOpenCodeTool(t, agent) {
    if (registeredTools.has(t.name)) return
    registeredTools.set(t.name, true)
    if (!oc.tool?.transform) return
    void Promise.resolve(oc.tool.transform((editor) => {
      editor.namespace?.({ name: 'aurabot', description: 'Aurabot 模块工具' })
      editor.add({
        name: t.name,
        description: String(t.description || t.name),
        input: t.input || t.schema || { type: 'object', properties: {} },
        options: { namespace: 'aurabot', codemode: false },
        execute: async (input) => {
          if (agent.denied.has(t.name)) return { content: `工具 ${t.name} 在本次会话被禁用` }
          try {
            const r = await t.execute(input, { agent })
            return { content: asText(r) }
          } catch (error) {
            return { content: `工具 ${t.name} 出错：${error?.message || error}` }
          }
        },
      })
    })).catch((error) => log.warn(`注册工具 ${t.name} 失败：${error?.message || error}`))
  }

  async function runTurn(agent, msg) {
    const myTurn = (agent.turn = (agent.turn || 0) + 1)
    console.info(`[aurabot] turn ${myTurn} start agent=${agent.id} preset=${agent.preset}`)
    const content = Array.isArray(msg?.content) ? msg.content : []
    const texts = content.filter((c) => c?.type === 'text').map((c) => c.text)
    const inputText = texts.at(-1) || ''
    const userText = texts.join('\n')

    const contextTexts = []
    for (const c of (agent.contexts || new Map()).values()) {
      try {
        const v = typeof c.text === 'function' ? await c.text() : c.text
        if (v) contextTexts.push(asText(v))
      } catch {}
    }
    const systemBits = []
    for (const key of ['aurabot_system', 'aurabot_persona', 'aurabot_rules_private']) {
      try {
        const fn = variables.get(key)
        const v = typeof fn === 'function' ? await fn() : fn
        if (v) systemBits.push(asText(v))
      } catch {}
    }
    const prompt = [...systemBits, ...contextTexts, userText || inputText].filter(Boolean).join('\n\n')

    try {
      if (!agent.ocSessionId && oc.session?.create) {
        const created = await oc.session.create({ title: `Aurabot · ${agent.id.slice(-8)}`, agent: options.agent || 'aurabot' })
        agent.ocSessionId = created?.id || created?.data?.id || created?.sessionID
        console.info(`[aurabot] turn ${myTurn} ocSession=${agent.ocSessionId}`)
      }
      if (!agent.ocSessionId) throw new Error('OpenCode 没有 session.create，无法创建会话')

      await oc.session.prompt({ sessionID: agent.ocSessionId, text: prompt || '（空消息）' })
      console.info(`[aurabot] turn ${myTurn} prompted`)
      try { await oc.session.wait({ sessionID: agent.ocSessionId }) } catch {}
      console.info(`[aurabot] turn ${myTurn} waited`)
      const messages = await oc.session.context({ sessionID: agent.ocSessionId })
      const rows = messages?.data || messages
      console.info(`[aurabot] turn ${myTurn} context rows=${Array.isArray(rows) ? rows.length : typeof rows}`)
      const reply = assistantTextFrom(rows) || '（模型没有返回文字）'
      console.info(`[aurabot] turn ${myTurn} reply=${reply.slice(0, 60)}`)

      emit('session/event', agent.session, {
        type: 'assistant/message',
        data: { turn: myTurn, message: { content: [{ type: 'text', text: reply }] } },
      })
      emit('session/event', agent.session, {
        type: 'turn/end',
        data: { turn: myTurn, reason: { kind: 'completed' } },
      })
    } catch (error) {
      emit('session/event', agent.session, {
        type: 'turn/end',
        data: { turn: myTurn, reason: { kind: 'error', failure: { message: String(error?.message || error) } } },
      })
      throw error
    }
  }

  // ---------- llm（后台小任务用） ----------
  const llm = {
    listProviders: () => ['opencode'],
    async listModels() {
      try {
        const list = await oc.model?.list?.()
        const rows = Array.isArray(list) ? list : (list?.data || [])
        return rows.map((m) => ({ id: m.id, name: m.name || m.id, provider: m.providerID || m.provider }))
      } catch { return [] }
    },
    async *stream(params = {}) {
      const system = params.system || ''
      const msgs = params.messages || []
      const last = [...msgs].reverse().find((m) => m?.role === 'user')
      const user = last ? asText(last.content) : ''
      const prompt = [system, user].filter(Boolean).join('\n\n') || asText(params.prompt || '')
      let text = ''
      try {
        const model = params.model?.providerID
          ? { providerID: params.model.providerID, id: params.model.id || params.model.model }
          : options.model
        if (oc.experimental?.generate?.text) {
          const r = await oc.experimental.generate.text({ ...(model ? { model } : {}), prompt })
          text = typeof r === 'string' ? r : (r?.text || '')
        }
      } catch (error) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error?.message || error) } } }
        return
      }
      if (text) yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  // ---------- 面板 HTTP 服务 ----------
  function startPanel() {
    if (server) return
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aurabot · OpenChamber 面板</title></head><body><div id="root"></div><script src="/aurabot/client.js"></script></body></html>`
    server = http.createServer(async (req, res) => {
      const url = req.url || '/'
      const path = url.split('?')[0]
      try {
        if (path === '/aurabot/' || path === '/aurabot' || path === '/aurabot/index.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(html)
          return
        }
        if (path === '/aurabot/client.js') {
          if (!existsSync(CLIENT_JS)) throw new Error('缺少 client/client.js')
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
          res.end(readFileSync(CLIENT_JS))
          return
        }
        if (path.startsWith('/aurabot/api/')) {
          const route = matchRoute(path)
          if (!route) { res.writeHead(404); res.end('no route ' + path); return }
          const chunks = []
          for await (const c of req) chunks.push(c)
          const body = Buffer.concat(chunks).toString('utf8')
          const request = {
            url: '/aurabot/api' + path.slice('/aurabot/api'.length) + (url.includes('?') ? '?' + url.split('?')[1] : ''),
            method: req.method || 'GET',
            headers: req.headers || {},
            async *[Symbol.asyncIterator]() { if (body) yield body },
            socket: { remoteAddress: '127.0.0.1' },
          }
          let status = 200
          const headers = {}
          const response = {
            set statusCode(v) { status = v },
            get statusCode() { return status },
            setHeader(k, v) { headers[k] = v },
            getHeader(k) { return headers[k] },
            end(data) { res.writeHead(status, headers); res.end(data == null ? '' : String(data)) },
          }
          await route.handler(request, response)
          return
        }
        res.writeHead(404)
        res.end('not found')
      } catch (error) {
        res.writeHead(500)
        res.end(String(error?.message || error))
      }
    })
    server.on('error', (error) => log.warn(`面板端口 ${panelPort} 启动失败：${error?.message || error}`))
    server.listen(panelPort, '127.0.0.1', () => log.info(`面板 http://127.0.0.1:${panelPort}/aurabot/`))
    disposers.push(() => new Promise((resolve) => server?.close(() => resolve())))
  }

  function matchRoute(path) {
    const exact = routes.get(path)
    if (exact) return exact
    const prefixes = [...routes.entries()]
      .filter(([p, r]) => r?.kind === 'prefix' && (path === p || path.startsWith(p + '/')))
      .sort((a, b) => b[0].length - a[0].length)
    return prefixes[0]?.[1]
  }

  // ---------- DSH 风格 ctx ----------
  const ctx = {
    logger: log,
    globalTools: new Map(),
    tools: {
      register: (t) => {
        if (!t?.name) return () => {}
        if (ctx.globalTools.has(t.name)) throw new Error(`dup tool ${t.name}`)
        ctx.globalTools.set(t.name, t)
        let active = true
        return () => { if (active && ctx.globalTools.get(t.name) === t) ctx.globalTools.delete(t.name); active = false }
      },
    },
    provide(name, value) {
      provided.set(name, value)
      return () => provided.delete(name)
    },
    effect(fn) {
      let d
      try { d = fn() } catch (error) { log.error('effect:', error) }
      if (typeof d === 'function') disposers.push(d)
      else if (d && typeof d.then === 'function') disposers.push(() => d.then((f) => typeof f === 'function' && f()).catch(() => {}))
      return () => { if (typeof d === 'function') d() }
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name).delete(fn)
    },
    interval(fn, ms) {
      const t = setInterval(fn, ms)
      return () => clearInterval(t)
    },
    systemPrompt: {
      variable(n, fn) {
        variables.set(n, fn)
        return () => variables.delete(n)
      },
    },
    webServer: {
      port: panelPort,
      register(r) {
        if (!r?.path) return () => {}
        routes.set(r.path, r)
        return () => routes.delete(r.path)
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      archiveSession(id) { this.archivedSessionIds.push(id) },
      list: () => workspaces,
      async create(path, title) {
        const w = { id: randomUUID(), path, title, sessionIds: [] }
        workspaces.push(w)
        return w
      },
    },
    agents: { get: (id) => agents.get(id) },
    sessions: {
      get: (id) => agents.get(id)?.session || null,
      async flush() {},
    },
    attachments: {
      async admitPromptContent(content) {
        return content.map((c) => (c?.type === 'image'
          ? { type: 'image', attachment: { attachmentId: randomUUID() }, mediaType: c.mediaType || 'image/png' }
          : c))
      },
    },
    llm,
    speechToText: {
      ready: () => false,
      snapshot: () => null,
      async transcribe() { return '' },
    },
    agentDefaultModel: {
      currentSelection: () => options.model || { providerID: 'magpie', id: 'auto/deepseek-v4.1-flash' },
    },
    services: {
      sessionController: {
        async create({ agentPreset } = {}) {
          const id = randomUUID()
          makeAgent(id, agentPreset)
          return { sessionId: id, agentPreset }
        },
        async rename() { return {} },
        async resolveAgent(id) {
          const a = agents.get(id) || agents.get('session-' + id)
          return a ? { agent: a } : { error: { code: 'session/not-found', message: 'not found' } }
        },
      },
    },
    get(name) {
      if (services.has(name)) return services.get(name)
      if (ctx.services[name]) return ctx.services[name]
      if (provided.has(name)) return provided.get(name)
      return ctx[name]
    },
  }

  ctx.ctx = ctx
  startPanel()

  async function dispose() {
    for (const d of [...disposers].reverse()) {
      try { await d() } catch {}
    }
    server = null
  }

  return { ctx, emit, agents, variables, routes, dispose, panelPort }
}
