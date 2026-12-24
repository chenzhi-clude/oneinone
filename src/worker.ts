import type {
  AgentStatusChangedEvent,
  AgentToolBeforeHookEvent,
  ChatScope,
  OrcaWorkerApi,
  PluginConfig,
  StorageBackend
} from './types.ts';
import { OneInOneEngine } from './core/engine.ts';

let activeEngine: OneInOneEngine | null = null;
const disposables: Array<{ dispose(): void }> = [];

function createOrcaStorage(orca: OrcaWorkerApi): StorageBackend {
  return {
    async get(key: string): Promise<unknown> {
      const res = (await orca.host.call('storage.get', { key })) as { value?: unknown };
      return res?.value ?? null;
    },
    async set(key: string, value: unknown): Promise<void> {
      await orca.host.call('storage.set', { key, value });
    },
    async delete(key: string): Promise<void> {
      await orca.host.call('storage.delete', { key });
    }
  };
}

async function readOrcaSettingsOverrides(orca: OrcaWorkerApi): Promise<Partial<PluginConfig>> {
  if (!orca.host.has('settings.get')) return {};
  try {
    const res = (await orca.host.call('settings.get', {})) as { settings?: Record<string, unknown> };
    const s = res?.settings;
    if (!s) return {};
    const patch: Partial<PluginConfig> = {};
    if (typeof s.dwsPath === 'string') patch.dwsPath = s.dwsPath;
    if (typeof s.dwsProfile === 'string') patch.dwsProfile = s.dwsProfile;
    if (typeof s.orcaCliPath === 'string') patch.orcaCliPath = s.orcaCliPath;
    if (typeof s.listenDirect === 'boolean') patch.listenDirect = s.listenDirect;
    if (typeof s.listenGroup === 'boolean') patch.listenGroup = s.listenGroup;
    if (typeof s.debounceSec === 'number') patch.debounceSec = s.debounceSec;
    if (s.triageMode === 'orca-agent' || s.triageMode === 'openai-api' || s.triageMode === 'heuristic') {
      patch.triageMode = s.triageMode;
    }
    if (typeof s.triageOrcaAgent === 'string') patch.triageOrcaAgent = s.triageOrcaAgent;
    if (typeof s.triageOrcaModel === 'string') patch.triageOrcaModel = s.triageOrcaModel;
    if (typeof s.enableScreenshotDownload === 'boolean') patch.enableScreenshotDownload = s.enableScreenshotDownload;
    if (typeof s.triageBaseUrl === 'string') patch.triageBaseUrl = s.triageBaseUrl;
    if (typeof s.triageModel === 'string') patch.triageModel = s.triageModel;
    if (typeof s.autoStartListener === 'boolean') patch.autoStartListener = s.autoStartListener;
    if (typeof s.enableReadOnlyGuardrail === 'boolean') patch.enableReadOnlyGuardrail = s.enableReadOnlyGuardrail;
    return patch;
  } catch {
    return {};
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const storage = createOrcaStorage(orca);
  const engine = new OneInOneEngine({
    orca,
    storage,
    async getTriageApiKey(): Promise<string | null> {
      if (!orca.host.has('secrets.get')) return null;
      try {
        const res = (await orca.host.call('secrets.get', { key: 'triageApiKey' })) as { value?: string | null };
        return res?.value ?? null;
      } catch {
        return null;
      }
    },
    async setTriageApiKey(value: string | null): Promise<void> {
      if (value) {
        await orca.host.call('secrets.set', { key: 'triageApiKey', value });
      } else {
        await orca.host.call('secrets.delete', { key: 'triageApiKey' });
      }
    }
  });

  activeEngine = engine;
  const overrides = await readOrcaSettingsOverrides(orca);
  await engine.init(overrides);

  // Sync fail-fast guardrail hook (no await before deny decision)
  disposables.push(
    orca.hooks.on('agent.tool.before', rawEvent => {
      return engine.handleToolBeforeHook(rawEvent as AgentToolBeforeHookEvent);
    })
  );

  // Agent status tracking for completion -> reply draft
  disposables.push(
    orca.events.on('agent.status.changed', rawEvent => {
      void engine.handleAgentStatusChanged(rawEvent as AgentStatusChangedEvent);
    })
  );

  // Palette & status bar commands
  disposables.push(
    orca.commands.register('oneinone.toggleListener', async () => {
      return await engine.toggleListeners();
    }),
    orca.commands.register('oneinone.refreshDiscovery', async () => {
      return await engine.refreshHostDiscovery();
    }),
    orca.commands.register('oneinone.simulateDemo', async () => {
      return await engine.simulateIncomingMessage({
        scope: 'group',
        senderName: '测试同事',
        text: '帮忙核查一下昨天订单支付金额差异，另外 order-api 登录接口报 500 超时需要修复一下'
      });
    })
  );

  // Panel RPC handlers
  disposables.push(
    orca.panels.handle('state.get', () => engine.getSnapshot()),
    orca.panels.handle('host.refresh', async () => {
      await engine.refreshHostDiscovery();
      return engine.getSnapshot();
    }),
    orca.panels.handle('listener.toggle', async () => {
      await engine.toggleListeners();
      return engine.getSnapshot();
    }),
    orca.panels.handle('config.save', async input => {
      const payload = (input ?? {}) as { patch?: Partial<PluginConfig>; apiKey?: string | null };
      return await engine.updateConfig(payload.patch ?? {}, payload.apiKey);
    }),
    orca.panels.handle('task.approveExec', async input => {
      const { taskId } = (input ?? {}) as { taskId: string };
      await engine.approveExecution(String(taskId || ''));
      return engine.getSnapshot();
    }),
    orca.panels.handle('task.approveReply', async input => {
      const { taskId, reply } = (input ?? {}) as { taskId: string; reply?: string };
      await engine.approveReply(String(taskId || ''), reply);
      return engine.getSnapshot();
    }),
    orca.panels.handle('task.reject', async input => {
      const { taskId, reason } = (input ?? {}) as { taskId: string; reason?: string };
      await engine.rejectTask(String(taskId || ''), reason);
      return engine.getSnapshot();
    }),
    orca.panels.handle('task.openWorkspace', async input => {
      const { taskId } = (input ?? {}) as { taskId: string };
      return { opened: await engine.openTaskWorkspace(String(taskId || '')) };
    }),
    orca.panels.handle('task.clearFinished', async () => {
      await engine.clearFinishedTasks();
      return engine.getSnapshot();
    }),
    orca.panels.handle('simulate.send', async input => {
      const payload = (input ?? {}) as { scope?: ChatScope; senderName?: string; text?: string };
      await engine.simulateIncomingMessage({
        scope: payload.scope === 'direct' ? 'direct' : 'group',
        senderName: payload.senderName || '模拟同事',
        text: String(payload.text || '')
      });
      return engine.getSnapshot();
    })
  );

  orca.log('oneinone worker activated');
}

export async function deactivate(): Promise<void> {
  while (disposables.length > 0) {
    const d = disposables.pop();
    try {
      d?.dispose();
    } catch {
      // ignore
    }
  }
  if (activeEngine) {
    await activeEngine.shutdown();
    activeEngine = null;
  }
}
