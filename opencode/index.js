// OpenChamber / OpenCode 插件入口
// 把 Aurabot 作为一个服务端插件挂进 OpenCode，复用 OpenCode 的会话/工具/模型。

import { Plugin } from '@opencode/plugin'
import { homedir } from 'node:os'
import { join } from 'node:path'

export default Plugin.define({
  id: 'aurabot',
  async setup(ctx) {
    const options = ctx.options || {}

    // 必须在 import host.js 之前设定数据目录（store.js 在模块加载时读 env）
    process.env.AURABOT_DATA_DIR ||= options.dataDir || join(homedir(), '.local/share/aurabot/data')
    process.env.AURABOT_SKIP_HARNESS_UPDATE ||= '1'

    const { createDshAdapter } = await import('./adapter.js')
    const bridge = createDshAdapter(ctx, options)

    try {
      await ctx.agent?.transform?.((editor) => {
        editor.update('aurabot', (agent) => {
          agent.description = 'Aurabot · 大肥鱼（QQ 里的 AI 伙伴）'
          agent.system =
            '你在 QQ 里以「大肥鱼」的身份说话。只输出要发给对方的话，不要解释你在做什么。' +
            '下面若有人格、规则和上下文，请严格遵守。'
        })
      })
    } catch (error) {
      console.warn('[aurabot] 注册 agent 失败：', error?.message || error)
    }

    let api = null
    try {
      const { apply } = await import('../src/host.js')
      api = apply(bridge.ctx)
      console.info(`[aurabot] 已挂载到 OpenCode｜面板 http://127.0.0.1:${bridge.panelPort}/aurabot/`)
    } catch (error) {
      console.error('[aurabot] 加载失败：', error?.stack || error)
      await bridge.dispose()
      throw error
    }

    return async () => {
      console.info('[aurabot] 卸载')
      await bridge.dispose()
      api = null
    }
  },
})
