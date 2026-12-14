# 本地改动（OpenChamber 分支）

本分支 fork 自 `aureth-labs/dsh-aurabot` 的 `main`（v1.3.4，纯 JS，MIT）。
改动只在 `opencode/` 与根 `package.json` 的 exports，**上游 `src/` 一行没改**。

## 做了什么

把 Aurabot 作为 OpenChamber / OpenCode V2 的服务端插件运行，不再需要 DSH 宿主：

- `opencode/adapter.js`：把 OpenCode 插件 ctx 包装成 DSH(Cordis) 风格宿主 ctx，
  实现 `effect / on / interval / provide / get / tools / systemPrompt / webServer /
  workspaceRegistry / agents / sessions / attachments / llm / sessionController` 等接口。
- `opencode/index.js`：`Plugin.define({ id: 'aurabot', setup })` 入口；设置
  `AURABOT_DATA_DIR` 后动态加载 `src/host.js`，并注册 `aurabot` agent。
- 大脑交给 OpenCode：每个 QQ 会话 → 一个 OpenCode session；
  `agent.followup` 走 `session.create/prompt/wait/context`，回复从 assistant 消息取。
- 模块工具经 `ctx.tool.transform` 注册到 OpenCode（namespace `aurabot`）。
- 面板：`ctx.webServer.register` 的路由挂到 Node http 服务，
  默认 `http://127.0.0.1:37621/aurabot/`。

## 数据

- 数据目录：`~/.local/share/aurabot/data`（从 Windows 的
  `~/.dsh/plugins-data/aurabot` 原样拷来：人格、memory.sqlite、心情、日记、表情、模块、chatlog）。
- 由 `AURABOT_DATA_DIR` 指定；可用插件 options 的 `dataDir` 覆盖。

## 配置

`~/.config/opencode/opencode.json`：

```jsonc
"plugins": [
  {
    "package": "/home/rinnki/项目/aurabot-openchamber/opencode",
    "options": {
      "panelPort": 37621,
      "model": { "providerID": "magpie", "id": "auto/deepseek-v4.1-flash" }
    }
  }
]
```

## 已知限制 / 待验证

- QQ 网关未接：config 里 OneBot WS 地址为空，目前用面板 `/aurabot/api/debug/say`
  验证整条对话链路。真实 QQ 仍需一个 OneBot v11 实现（Lagrange / NapCat 等）。
- 图片输入：OpenCode prompt 目前只送文本；图片会话识别未接通。
- 语音/翻唱/生图：沿用原模块；RVC 翻唱仅 Windows，生图需 ComfyUI。
- 工具权限：`tools.restrict` 在 OpenCode 侧只做了粗略映射，未做宿主级沙箱。

## 协议

上游 MIT，第三方署名见 `LICENSE` 与 `THIRD-PARTY-NOTICES.md`。
本分支同样 MIT；社区桌宠素材为 CC BY-NC-SA 4.0，不随本仓库分发。
