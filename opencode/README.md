# Aurabot · OpenChamber 插件

把 Aurabot v1.3.4 作为 OpenCode V2 服务端插件运行，不需要安装 DeepSeek Harness 宿主。
大脑用 OpenCode 的 session / tool / model，人格与数据沿用原有 `AURABOT_DATA_DIR`。

## 安装

1. 本目录依赖 `@opencode/plugin`：

   ```bash
   cd opencode && npm install --registry=https://registry.npmmirror.com
   ```

2. 在 `~/.config/opencode/opencode.json` 加：

   ```jsonc
   "plugins": [
     {
       "package": "/home/rinnki/项目/aurabot-openchamber/opencode",
       "options": {
         "panelPort": 37621,
         "dataDir": "/home/rinnki/.local/share/aurabot/data",
         "model": { "providerID": "magpie", "id": "auto/deepseek-v4.1-flash" }
       }
     }
   ]
   ```

3. 配置保存后 OpenCode 自动重载。面板：`http://127.0.0.1:37621/aurabot/`

## 验证过的链路

- 插件加载、127 条面板路由、模块启动
- `/aurabot/api/state` 返回原人格/记忆配置
- `/aurabot/api/debug/say` 走完整链路：QQ 会话 → OpenCode session → 模型 → 回复

## 限制

- 真实 QQ 收发仍需 OneBot v11 网关（Lagrange / NapCat / Docker SnowLuma）
- 图片输入、翻唱 RVC 未适配 OpenCode 会话
- 面板客户端是原 DSH 打包版，部分「宿主相关」按钮可能无效
