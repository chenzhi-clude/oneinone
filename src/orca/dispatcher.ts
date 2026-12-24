import { execFile as nodeExecFile } from 'node:child_process';
import type {
  MessageBatch,
  OrcaAgentInfo,
  OrcaBotInfo,
  OrcaHostSnapshot,
  OrcaProjectInfo,
  OrcaWorkerApi,
  OrcaWorkspaceInfo,
  PluginConfig,
  TaskItem
} from '../types.ts';
import type { ExecFileFn } from '../dws/client.ts';
import type { DwsClient } from '../dws/client.ts';
import { truncateText } from '../core/store.ts';

function defaultExec(cmd: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(cmd, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

function slugifyTask(task: TaskItem): string {
  const prefix = task.kind === 'bug-fix' ? 'fix' : 'feat';
  const ascii = task.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const shortId = task.id.replace(/[^a-z0-9]/gi, '').slice(-6);
  return ascii ? `oneinone-${prefix}-${ascii}-${shortId}` : `oneinone-${prefix}-${shortId}`;
}

export class OrcaDispatcher {
  private readonly orca: OrcaWorkerApi;
  private readonly dwsClient: DwsClient;
  private readonly execFileFn: ExecFileFn;

  constructor(orca: OrcaWorkerApi, dwsClient: DwsClient, execFileFn?: ExecFileFn) {
    this.orca = orca;
    this.dwsClient = dwsClient;
    this.execFileFn = execFileFn ?? defaultExec;
  }

  async discoverHostState(config: PluginConfig): Promise<OrcaHostSnapshot> {
    let projects: OrcaProjectInfo[] = [];
    let workspaces: OrcaWorkspaceInfo[] = [];
    let installedAgents: OrcaAgentInfo[] = [];
    let bots: OrcaBotInfo[] = [];

    if (this.orca.host.has('project.list')) {
      try {
        const res = (await this.orca.host.call('project.list', {})) as { projects?: OrcaProjectInfo[] };
        if (Array.isArray(res?.projects)) projects = res.projects;
      } catch {
        // leave empty
      }
    }

    if (this.orca.host.has('workspace.list')) {
      try {
        const res = (await this.orca.host.call('workspace.list', { includeStatus: true })) as {
          workspaces?: OrcaWorkspaceInfo[];
        };
        if (Array.isArray(res?.workspaces)) workspaces = res.workspaces;
      } catch {
        // leave empty
      }
    }

    const orcaCli = config.orcaCliPath || 'orca';
    try {
      const { stdout } = await this.execFileFn(orcaCli, ['agent', 'installed', '--json'], 6000);
      const parsed = JSON.parse(stdout) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { agents?: unknown[] }).agents)
          ? (parsed as { agents: unknown[] }).agents
          : [];
      installedAgents = arr
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
        .map(a => ({
          id: String(a.id || a.name || '').trim(),
          name: String(a.name || a.displayName || a.id || '').trim(),
          isDefault: Boolean(a.default || a.isDefault)
        }))
        .filter(a => Boolean(a.id));
    } catch {
      // Fallback common list if CLI unavailable in dev environment
      installedAgents = [
        { id: 'claude', name: 'Claude Code', isDefault: true },
        { id: 'codex', name: 'Codex' },
        { id: 'opencode', name: 'OpenCode' },
        { id: 'gemini', name: 'Gemini CLI' }
      ];
    }

    try {
      const { stdout } = await this.execFileFn(orcaCli, ['bot', 'list', '--json'], 6000);
      const parsed = JSON.parse(stdout) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { bots?: unknown[] }).bots)
          ? (parsed as { bots: unknown[] }).bots
          : [];
      bots = arr
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'))
        .map(b => ({
          name: String(b.name || b.id || '').trim(),
          model: typeof b.model === 'string' ? b.model : undefined
        }))
        .filter(b => Boolean(b.name));
    } catch {
      bots = [];
    }

    const dwsProfiles = await this.dwsClient.listProfiles(config.dwsPath || 'dws');

    return {
      projects,
      workspaces,
      installedAgents,
      bots,
      dwsProfiles,
      refreshedAt: Date.now()
    };
  }

  resolveProject(hint: string, config: PluginConfig, projects: OrcaProjectInfo[], defaultProjectId: string): OrcaProjectInfo | null {
    const lowerHint = hint.trim().toLowerCase();
    if (lowerHint) {
      for (const alias of config.projectAliases) {
        if (
          lowerHint.includes(alias.keyword.toLowerCase()) ||
          alias.keyword.toLowerCase().includes(lowerHint)
        ) {
          const hit = projects.find(p => p.id === alias.projectId);
          if (hit) return hit;
        }
      }
      const exactOrPartial = projects.find(
        p => p.name.toLowerCase() === lowerHint || p.name.toLowerCase().includes(lowerHint) || lowerHint.includes(p.name.toLowerCase())
      );
      if (exactOrPartial) return exactOrPartial;
    }

    if (defaultProjectId) {
      const def = projects.find(p => p.id === defaultProjectId);
      if (def) return def;
    }
    return null;
  }

  buildTaskPrompt(task: TaskItem, batch: MessageBatch | null, config: PluginConfig): string {
    const route = config.routes[task.kind];
    const kindLabels = {
      'data-check': '数据核查（严格只读）',
      'ops-action': '执行操作（变更需人工确认）',
      'dev-feature': '项目开发（独立 git worktree）',
      'bug-fix': '修复 Bug（独立 git worktree）'
    } as const;

    const lines = [
      `# oneinone 事务委派单 (${task.id})`,
      `- **事务类型**: ${kindLabels[task.kind]}`,
      `- **钉钉来源**: ${task.scope === 'direct' ? '单聊' : '群聊'} · 发送人：${task.senderName}`,
      `- **事务标题**: ${task.title}`,
      `- **任务要求**: ${task.summary}`,
      task.projectHint ? `- **涉及项目线索**: ${task.projectHint}` : '',
      task.executionPlan ? `- **已确认执行计划**: ${task.executionPlan}` : '',
      '',
      '## 原始消息上下文',
      batch ? batch.combinedText : task.sourceText
    ];

    if (batch && batch.contextMessages.length > 0) {
      lines.push('', '## 会话近期参考消息');
      for (const cm of batch.contextMessages.slice(-6)) {
        lines.push(`- [${cm.senderName}] ${cm.content}`);
      }
    }

    const imgLines: string[] = [];
    if (batch && batch.images && batch.images.length > 0) {
      for (const img of batch.images) {
        imgLines.push(`- \`${img.localPath}\` (来源消息 ${img.messageId})`);
      }
    } else if (task.imagePaths && task.imagePaths.length > 0) {
      for (const p of task.imagePaths) {
        imgLines.push(`- \`${p}\``);
      }
    }
    if (imgLines.length > 0) {
      lines.push('', '## 附带钉钉截图（已自动下载至本机，请直接读取查看）', ...imgLines);
    }
    if (batch && batch.imageErrors && batch.imageErrors.length > 0) {
      lines.push('', '## 截图下载异常说明', ...batch.imageErrors.map(e => `- ${e}`));
    }

    if (route?.extraPrompt) {
      lines.push('', '## 执行边界与规范', route.extraPrompt);
    }

    lines.push(
      '',
      '## 输出格式要求',
      '完成后请给出简洁结论与验证依据，并在回复最末尾附上可直接发回钉钉的回复草稿：',
      '=== REPLY_DRAFT ===',
      '<给发送人或群聊的中文简洁回复>',
      '=== END_REPLY_DRAFT ==='
    );

    return lines.filter(l => l !== undefined && l !== null).join('\n');
  }

  async dispatchTask(
    task: TaskItem,
    batch: MessageBatch | null,
    config: PluginConfig,
    snapshot: OrcaHostSnapshot
  ): Promise<{
    orcaProjectId?: string;
    orcaWorkspaceId?: string;
    orcaTerminalId?: string;
    orcaAgent: string;
    simulatedOutput?: string;
    simulatedReply?: string;
  }> {
    const route = config.routes[task.kind];
    const agent = route?.agent || snapshot.installedAgents.find(a => a.isDefault)?.id || 'claude';
    const matchedProject = this.resolveProject(task.projectHint, config, snapshot.projects, route?.defaultProjectId || '');

    if (task.simulated) {
      const fakeWsId = matchedProject ? `sim-wt-${matchedProject.id}` : route?.workspaceId || 'sim-ws-default';
      const fakeTermId = `sim-term-${task.id}`;
      const replyMap = {
        'data-check': `已只读核查「${task.title}」：核对近 24h 明细一致，无异常写入操作，详细口径已备查。`,
        'ops-action': `已按批准计划执行「${task.title}」，健康检查通过，服务状态正常。`,
        'dev-feature': `已在隔离分支完成「${task.title}」开发与单元测试，改动已就绪等待 Review。`,
        'bug-fix': `已在隔离分支定位并修复「${task.title}」，回归测试全部通过，可安排合并发布。`
      } as const;
      return {
        orcaProjectId: matchedProject?.id,
        orcaWorkspaceId: fakeWsId,
        orcaTerminalId: fakeTermId,
        orcaAgent: agent,
        simulatedOutput: `[SIMULATED] ${agent} completed ${task.kind} in ${fakeWsId}\n=== REPLY_DRAFT ===\n${replyMap[task.kind]}\n=== END_REPLY_DRAFT ===`,
        simulatedReply: replyMap[task.kind]
      };
    }

    const prompt = this.buildTaskPrompt(task, batch, config);

    // Coding & bug-fix tasks spawn an isolated git worktree when a git project matches
    if (
      (task.kind === 'dev-feature' || task.kind === 'bug-fix') &&
      matchedProject &&
      matchedProject.kind === 'git' &&
      this.orca.host.has('workspace.create')
    ) {
      const res = (await this.orca.host.call('workspace.create', {
        projectId: matchedProject.id,
        ...(matchedProject.hostId ? { hostId: matchedProject.hostId } : {}),
        name: slugifyTask(task),
        agent,
        prompt,
        open: false
      })) as { workspaceId: string; terminalId?: string };

      return {
        orcaProjectId: matchedProject.id,
        orcaWorkspaceId: res.workspaceId,
        orcaTerminalId: res.terminalId,
        orcaAgent: agent
      };
    }

    // Operational / data-check tasks launch in configured workspace or first workspace
    const targetWorkspaceId =
      route?.workspaceId ||
      (matchedProject ? snapshot.workspaces.find(w => w.projectId === matchedProject.id)?.id : undefined) ||
      snapshot.workspaces[0]?.id;

    if (!targetWorkspaceId) {
      throw new Error('未找到可用的 Orca 工作区，请在「路由」页配置默认工作区或先在 Orca 中打开项目。');
    }

    const res = (await this.orca.host.call('agent.launch', {
      workspaceId: targetWorkspaceId,
      agent,
      prompt
    })) as { terminalId: string };

    return {
      orcaProjectId: matchedProject?.id,
      orcaWorkspaceId: targetWorkspaceId,
      orcaTerminalId: res.terminalId,
      orcaAgent: agent
    };
  }

  async readTerminalOutput(terminalId: string): Promise<string[]> {
    if (!this.orca.host.has('terminal.read')) return [];
    const res = (await this.orca.host.call('terminal.read', {
      terminalId,
      maxLines: 140
    })) as { lines?: string[] };
    return Array.isArray(res?.lines) ? res.lines : [];
  }

  extractReplyDraft(lines: string[], task: TaskItem): { outputSummary: string; replyDraft: string } {
    const cleaned = lines.map(stripAnsi).join('\n').trim();
    const blockMatch = cleaned.match(/=== REPLY_DRAFT ===\s*([\s\S]*?)\s*=== END_REPLY_DRAFT ===/);
    if (blockMatch && blockMatch[1].trim()) {
      return {
        outputSummary: truncateText(cleaned.replace(blockMatch[0], '').trim() || blockMatch[1].trim(), 900),
        replyDraft: truncateText(blockMatch[1].trim(), 1200)
      };
    }

    const nonEmptyLines = cleaned
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    const tail = nonEmptyLines.slice(-8).join('\n');
    const summary = tail || `已完成「${task.title}」，请在 Orca 工作区查看完整输出。`;
    return {
      outputSummary: truncateText(summary, 900),
      replyDraft: truncateText(`关于「${task.title}」的处理结果：\n${summary}`, 1200)
    };
  }
}
