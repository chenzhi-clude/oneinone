<p align="center">
  <img src="assets/icon.svg" width="68" height="68" alt="钉钉 Bot 桥接">
</p>

<h1 align="center">钉钉 Bot 桥接</h1>

<p align="center">
  将钉钉官方 <code>dws</code> CLI 全量单聊 / 群聊消息与截图直接接入 <strong>Orca 原生 Bot 体系</strong>。<br>
  零构建 · 零第三方依赖 · 零额外 API Key · 3 步即用。
</p>

---

## 核心特性

- **全量消息监听**：自动探测本机 `dws`（支持 Windows / macOS / Linux），独立托管单聊与群聊两路 NDJSON 长连接，遵守 DWS `0/2/1` 退避与 `terminal_hold` 保护，自动过滤自己发出的消息与低信息量确认词。
- **一键绑定 Orca Bot**：点击 **「接入该 Bot」** 后自动启动 `127.0.0.1` 回环 MCP 服务，并挂载 `dingtalk` 工具（`dingtalk_reply` / `dingtalk_recent` / `dingtalk_status`）到目标 Bot。
- **截图自动下载**：识别直发、引用、合并转发中的图片并下载至本机临时目录（24 小时自动清理），通过 `orca orchestration send --file` 一并交给 Bot 处理。
- **安全回复机制**：默认 **回复前由我确认**（在面板顶部弹出可编辑草稿，点确认才回发），也可随时切换为 **Bot 直接回复钉钉**。
- **内置 4 页签面板与使用说明**：`概览` / `记录` / `高级` / `说明`，支持暗色与浅色主题自适应、一键复制命令与诊断日志。

## 前置准备

1. **Orca** `>= 1.4.276`，并在左侧栏至少创建 1 个 Bot（例如「钉钉总管」）。
2. **钉钉官方 [`dws` CLI](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli)** 已安装并完成登录：

```sh
dws auth login
```

## 安装与自动更新

### 方式一：社区 Catalog 安装（推荐，支持自动更新）

打开 Orca **设置 → 插件（Settings → Plugins）**，取消勾选「主题」筛选后搜索 **`钉钉 Bot 桥接`** 或 **`dingtalk`**，点击安装即可。

- 后续发版会在 Orca 中自动检测并更新（若版本新增权限，会弹出 **Review update** 确认）。
- 若此前通过 Git URL 安装过旧版本，在「已安装」中卸载旧副本并从社区 Catalog 安装一次即可切到自动更新源。

### 方式二：Git URL / CLI 安装

在 Orca **设置 → 插件 → 添加插件 → From a Git URL…** 中填入：

```text
https://github.com/chenzhi-clude/oneinone
```

通过 CLI 安装或原地升级（Linux 请将 `orca` 替换为 `orca-ide`）：

```sh
# 原地升级到最新版本（无需卸载重装）
orca plugin update chenzhi-clude.dingtalk
```

### 方式三：本地开发调试

```sh
orca plugin validate .
orca plugin dev watch .
```

也可以在 **设置 → 插件 → `⋯` → Development folders…** 中直接挂载本地目录热加载。

## 3 步快速开始

打开右侧边栏的 **「钉钉 Bot 桥接」** 面板：

1. **钉钉 dws CLI**：确认显示「已就绪」及你的账号名称；若未自动检测到，可在「高级」页手动填写 `dws` 绝对路径。
2. **绑定 Orca Bot**：在下拉列表中选择你的 Bot，点击 **「接入该 Bot」**，状态变为「已挂载 MCP」即可。
3. **监听范围与回复模式**：勾选 **单聊消息 / 群聊消息 / 自动下载截图**，选择回复模式，点击右上角 **「启动」**。

> 建议首次接入时保持 **「回复前由我确认」**，并在「高级 → 发送测试消息」中发一条模拟消息验证链路（模拟消息不会发往真实钉钉）。

## 面板功能一览

| 页签 | 说明 |
| --- | --- |
| **概览** | 顶部实时显示单聊流 / 群聊流状态，提供 3 步配置向导与核心开关（即改即生效） |
| **记录** | 查看最近转发消息、Bot 名称、截图数量、回复状态与报错详情，支持一键清空 |
| **高级** | 发送模拟单聊/群聊测试消息、配置对话模式（主对话 / 按会话开新对话）、防抖窗口、自定义 CLI 路径、DWS Profile、忽略名单及**一键复制诊断日志** |
| **说明** | 内置快速上手指南、模式对照、更新命令与常见问题排查 |

> 当有待确认或发送失败的回复草稿时，草稿卡片会固定显示在面板顶部，不受当前页签影响。

## 权限说明

插件采用 Orca Manifest v2，仅申请以下 5 项最小权限（无外部 HTTP 请求地址）：

| 权限 | 用途 |
| --- | --- |
| `storage:own` | 保存插件配置、转发记录、待确认草稿、诊断日志及本地 MCP Token |
| `settings:own` | 同步 `targetBot`、`replyMode`、`autoStart` 3 项设置到 Orca 设置页 |
| `notifications:show` | 有新的待确认回复草稿时发送桌面通知 |
| `workspace:read` | 查找绑定 Bot 对应的主工作区 |
| `workspace:write` | 支持点击「打开对话」跳转到绑定 Bot 的工作区 |

## 常见问题排查

### 回复钉钉提示「参数错误」

1. 确认已更新到 `v0.2.4` 及以上版本（已修复 D 版本 `openDingTalkId` 校验与单聊伪 `conversationId` 误传 `--group` 的问题）。
2. 检查回复正文是否包含 `@all` 或 `@D...`：若正文中出现但未配合 `--at-*` 声明，`dws` 会直接拒绝发送。
3. 打开面板 **「高级 → 诊断日志」** 点击「复制全部」，查看失败日志中的脱敏路由（如 `scope=direct --group cid…xyz`）及 `dws` 返回的 `upstream_code` / `stage` / `details`。
4. 检查本机 `dws --version` 是否为最新版本（Windows 环境下优先使用 `dws.exe` 而非 `dws.cmd`）。

### 收不到钉钉消息

- 确认「概览」顶部的 **单聊流 / 群聊流** 显示为绿色「监听中」。
- 插件会自动过滤**自己发出的消息**，以及 `收到`、`好的`、`OK` 等低信息量确认词。
- 检查 **「高级 → 忽略会话 ID / 忽略发送人」** 是否误填。

### 提示「端口已变，需重绑」

本地回环 MCP 默认监听 `19831` 端口，若端口被占用会自动切换临时端口。回到「概览」重新点击一次 **「接入该 Bot」** 即可自动更新 MCP 地址。

## 本地校验

```sh
npm run check
```

依次执行：
- `npm run validate:manifest`：校验 `orca-plugin.json`、权限清单与面板零外部 URL 约束；
- `npm test`：运行 `tests/*.test.ts` 全部单元测试；
- `npm run simulate`：端到端模拟来信 → 转交 Bot → MCP `dingtalk_reply` → 确认草稿 → `dws` 精确回复。

## License

[MIT](LICENSE)
