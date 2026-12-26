<img src="assets/icon.svg" width="56" height="56" alt="oneinone">

# oneinone — Orca 钉钉 Bot 桥接插件

把 **钉钉官方 `dws` CLI 全量单聊/群聊消息与截图** 直接接入 **Orca 原生 Bot 体系**。零构建、零第三方运行依赖、零额外 API Key、3 步即用：

1. **自动探测本机 `dws`（支持 Windows / macOS / Linux）**：独立托管 `all-direct` 与 `all-group` 两路 NDJSON 长连接，遵守 DWS `0/2/1` 退避策略。
2. **一键接入你的 Orca Bot**：点击 **「接入该 Bot」**，插件自动启动本机 `127.0.0.1` 回环 MCP 服务并挂载 `dingtalk` 工具（`dingtalk_reply` / `dingtalk_recent` / `dingtalk_status`）到选中的 Bot。
3. **截图自动下载并转交 Bot**：自动识别直发、引用、转发中的图片并下载至本机临时目录（24 小时自动清理），通过 `orca orchestration send --to bot:<Bot名> --type handoff --body-file ... --file <截图>` 交给 Bot；Bot 可自行回答、转派其他专业 Bot，或启动 Worktree Worker 处理。
4. **两种回复模式**：默认 **回复前由我确认**（在面板顶部弹出可编辑草稿），也可一键切换为 **Bot 直接回复钉钉**。

## 3 步安装使用

### 前置准备
- Orca `>= 1.4.276`（左侧栏至少创建 1 个 Bot，例如「钉钉总管」）
- 已安装并登录官方 [`dws` CLI](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli)（执行过 `dws auth login`）

### 安装插件
在 Orca 打开 **Settings → Plugins → Add plugin → From a Git URL…**，填入：

```text
https://github.com/chenzhi-clude/oneinone
```

或者本地开发挂载：

```sh
orca plugin validate .
orca plugin dev watch .
```

### 启用 3 步配置
打开右侧边栏 **「钉钉 Bot 桥接」** 面板：
1. **钉钉 `dws`**：自动显示是否检测到 `dws` 与默认账号；
2. **绑定 Orca Bot**：选择你的 Bot，点击 **「接入该 Bot」**（自动挂载 `dingtalk` MCP 工具）；
3. **核心开关**：勾选 **单聊 / 群聊 / 自动下载截图**，选择 **回复前由我确认** 或 **Bot 直接回复钉钉**，点击右上角 **「启动监听」** 即可。

需要调整对话模式（主对话 / 按会话开新对话）、防抖秒数、忽略名单、自定义路径或发送测试消息，展开底部 **「高级设置与测试」** 即可。

## 本地校验

```sh
npm run check
```

包含：
- `npm run validate:manifest`：校验 `orca-plugin.json`（Manifest v2，5 项最小权限，3 项精简设置，零外部 URL）；
- `npm test`：运行 `tests/*.test.ts`（覆盖 Windows/POSIX 路径探测、Bot 发现与 MCP 挂载、回环 HTTP MCP、图片下载、`consent_required` 容错与无宿主调用退出）；
- `npm run simulate`：端到端模拟钉钉带截图来信 → `orca orchestration send --file` → Bot 调真实 HTTP MCP `dingtalk_reply` → 确认草稿 → `dws` 精确回复。

## License

MIT
