<img src="assets/icon.svg" width="56" height="56" alt="oneinone">

# oneinone — Orca 钉钉事务分诊与派单插件

将 **钉钉官方 `dws` CLI 全量监听** 与 **Orca 原生 Agent 订阅 / Worktree / Hook 管理** 结合，在零 Web 控制台、零构建步骤、**无需额外 API Key** 的前提下，实现：

1. **全量主动监听**：独立托管 `dws event +listen-im --kind all-direct` 与 `--kind all-group` 两路 NDJSON 长连接，无需别人 `@机器人`；严格遵守 DWS `0/2/1` 重试退避与 `SIGTERM` 优雅退出。
2. **默认复用 Orca 自带 Agent 订阅做分诊（零额外 API Key）**：
   - 默认 `triageMode: "orca-agent"`，直接复用你在 Orca 登录好的 CLI Agent（Claude Code / Codex / OpenCode / Gemini 等），优先通过 `orca agent send` 复用热会话，节省耗时与额度。
   - 分诊提示词强制限定「仅阅读与输出 JSON，禁止写操作」；也保留 `openai-api`（可选填 Key）和 `heuristic`（离线规则）模式，异常时自动降级。
3. **自动下载钉钉消息截图给 Orca Agent 直接查看**：
   - 自动识别单聊/群聊、引用消息及合并转发中的图片与截图（忽略 `.pdf` / `.zip` 等非图片附件，且图片-only 消息不会被噪音过滤丢弃）。
   - 使用官方 `dws` 相对路径命令（`+messages-resource-download` 与 `+messages-mget --download-resources` 兜底，`fileId` 遇 `RESOURCE_NOT_FOUND` 绝不改写为 `mediaId`），下载至临时目录 `oneinone-media/batch_<id>/`，单批上限 6 张、20 秒超时、24 小时自动清理。
   - 本机截图绝对路径自动写入**分诊提示词**与**派发的 Orca 任务提示词**，多模态 Agent 可直接读图排查报错。
4. **4 类事务精准复用 Orca 能力**：
   - `data-check`（数据核查）→ `agent.launch`，并由 `agent.tool.before` Hook **硬性限制只读**（拦截写文件、写/删库 SQL、变更 Shell 及非 GET 写请求）。
   - `ops-action`（执行操作）→ 默认 `L3_CONFIRM_EXEC`，先挂起执行计划等你批准，未批准前由 Hook 拦截变更工具。
   - `dev-feature`（项目开发）& `bug-fix`（修复 Bug）→ 按项目别名或仓库名自动匹配 Orca 项目，调用 `workspace.create` 创建**独立 Git Worktree**；安全带禁止强推与直推 `main`/`master`。
5. **分级安全回发**：`L1_AUTO`（带会话冷却与每日上限保护）、`L2_CONFIRM_REPLY`（默认，草稿审核后发回）、`L3_CONFIRM_EXEC`（高危执行前确认）。回发强制使用事件中的真实 `conversation_id` 或 `sender_open_dingtalk_id`。

## 环境要求

- Orca `>= 1.4.300`（已在 Orca 中登录至少 1 个 CLI Agent）
- Node.js `>= 22.0.0`（本地跑测试/模拟脚本）
- 已完成企业授权登录的官方 [`dws` CLI](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli)

## 安装到 Orca 开发调试

```sh
# 验证清单
orca plugin validate .

# 开发模式挂载（热重载）
orca plugin dev watch .

# 或直接加载
orca plugin dev load .
```

首次加载需审核 `orca-plugin.json` 中声明的最小权限并确认指纹。之后在 Orca 右侧边栏打开 **「oneinone 事务中枢」** 面板：
- 在 **「路由」** 页为 4 类事务选择 Orca Agent、默认仓库/工作区、以及项目关键词别名；
- 在 **「设置」** 页选择分诊 Agent（默认复用 Orca 订阅，无需填 Key）、按需开关截图自动下载，并编辑 `ME.md` 偏好；
- 在 **「监听」** 页先用内置 **「模拟一条钉钉消息」** 自测，再点击 **「启动监听」** 接入真实钉钉。

## 本地验证（不发送真实钉钉消息）

```sh
npm run check
```

包含三项检查：
- `npm run validate:manifest`：校验 `orca-plugin.json`（Manifest v2）、权限白名单、面板零外部 URL 隔离与无二进制文件；
- `npm test`：运行 `tests/*.test.ts`（含图片解析、`DwsMediaDownloader` 相对路径与 `fileId` 回退、24h 清理、Orca 订阅热会话复用与端到端截图链路）；
- `npm run simulate`：端到端模拟多条钉钉消息（含截图附件）→ 零 API Key 走 Orca 订阅分诊 → 截图路径注入 Worktree Prompt → `agent.tool.before` 拦删库 → `L3` 执行审批 → `L2` 回复审核 → 输出 `dws` 精确回复命令。

## License

MIT
