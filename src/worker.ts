import type { ChatScope, OrcaWorkerApi, PluginConfig, StorageBackend } from './types.ts';
import { isConsentOrCancelError, toJsonSafe } from './core/store.ts';
import { OneInOneEngine } from './core/engine.ts';

let activeEngine: OneInOneEngine | null = null;
const disposables: Array<{ dispose(): void }> = [];

function createOrcaStorage(orca: OrcaWorkerApi): StorageBackend {
  return {
    async get(key: string): Promise<unknown> {
      try {
        if (orca.storage?.get) {
          return (await orca.storage.get(key)) ?? null;
        }
        const res = (await orca.host.call('storage.get', { key })) as { value?: unknown };
        return res?.value ?? null;
      } catch (err) {
        if (isConsentOrCancelError(err)) return null;
        throw err;
      }
    },
    async set(key: string, value: unknown): Promise<void> {
      const safe = toJsonSafe(value);
      try {
        if (orca.storage?.set) {
          await orca.storage.set(key, safe);
          return;
        }
        await orca.host.call('storage.set', { key, value: safe });
      } catch (err) {
        if (isConsentOrCancelError(err)) return;
        throw err;
      }
    },
    async delete(key: string): Promise<void> {
      try {
        if (orca.storage?.delete) {
          await orca.storage.delete(key);
          return;
        }
        await orca.host.call('storage.delete', { key });
      } catch (err) {
        if (isConsentOrCancelError(err)) return;
        throw err;
      }
    }
  };
}

async function readOrcaSettingsOverrides(orca: OrcaWorkerApi): Promise<Partial<PluginConfig>> {
  try {
    let raw: unknown;
    if (orca.settings?.get) {
      raw = await orca.settings.get();
    } else if (orca.host.has('settings.get')) {
      const res = (await orca.host.call('settings.get', {})) as { settings?: Record<string, unknown> };
      raw = res?.settings;
    }
    if (!raw || typeof raw !== 'object') return {};
    const s = raw as Record<string, unknown>;
    const patch: Partial<PluginConfig> = {};
    if (typeof s.targetBot === 'string' && s.targetBot.trim()) patch.targetBot = s.targetBot.trim();
    if (s.replyMode === 'confirm' || s.replyMode === 'auto') patch.replyMode = s.replyMode;
    if (typeof s.autoStart === 'boolean') patch.autoStart = s.autoStart;
    return patch;
  } catch {
    return {};
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const engine = new OneInOneEngine({
    orca,
    storage: createOrcaStorage(orca)
  });
  activeEngine = engine;

  // Register ALL commands and panel RPC handlers synchronously BEFORE any await
  const registerPanel = (name: string, fn: (input: unknown) => unknown) => {
    disposables.push(
      orca.panels.handle(name, async input => toJsonSafe(await fn(input)))
    );
  };

  disposables.push(
    orca.commands.register('oneinone.toggleListener', async () => toJsonSafe(await engine.toggleListeners())),
    orca.commands.register('oneinone.openBot', async () => toJsonSafe({ opened: await engine.openBoundBot() }))
  );

  registerPanel('state.get', () => engine.getSnapshot());
  registerPanel('env.refresh', async () => {
    await engine.refreshEnvironment();
    return engine.getSnapshot();
  });
  registerPanel('bot.bind', async input => {
    const { botName } = (input ?? {}) as { botName?: string };
    return await engine.bindBot(String(botName ?? ''));
  });
  registerPanel('bot.open', async () => ({ opened: await engine.openBoundBot() }));
  registerPanel('listener.toggle', async () => {
    await engine.toggleListeners();
    return engine.getSnapshot();
  });
  registerPanel('config.save', async input => {
    const patch = (input ?? {}) as Partial<PluginConfig>;
    return await engine.updateConfig(patch);
  });
  registerPanel('draft.approve', async input => {
    const { draftId, markdown } = (input ?? {}) as { draftId?: string; markdown?: string };
    await engine.approveReplyDraft(String(draftId ?? ''), markdown);
    return engine.getSnapshot();
  });
  registerPanel('draft.reject', async input => {
    const { draftId } = (input ?? {}) as { draftId?: string };
    await engine.rejectReplyDraft(String(draftId ?? ''));
    return engine.getSnapshot();
  });
  registerPanel('simulate.send', async input => {
    const payload = (input ?? {}) as { scope?: ChatScope; senderName?: string; text?: string };
    await engine.simulateToBot({
      scope: payload.scope === 'direct' ? 'direct' : 'group',
      senderName: payload.senderName || '测试同事',
      text: payload.text
    });
    return engine.getSnapshot();
  });
  registerPanel('deliveries.clear', async () => {
    await engine.clearDeliveries();
    return engine.getSnapshot();
  });

  const overrides = await readOrcaSettingsOverrides(orca);
  await engine.init(overrides);

  // Kick off slow CLI discovery/env check after activate returns
  void engine.bootstrapBackground().catch(err => {
    orca.log(`[oneinone] bootstrap warning: ${err instanceof Error ? err.message : String(err)}`);
  });

  orca.log('oneinone worker activated (v0.2.2 Bot Bridge)');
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
  const engine = activeEngine;
  activeEngine = null;
  if (engine) {
    await engine.shutdown().catch(() => undefined);
  }
}
