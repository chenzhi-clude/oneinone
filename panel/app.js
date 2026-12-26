(() => {
  'use strict';

  const DELIVERY_STATUS = {
    delivered: { label: '已转交 Bot', cls: 'pill-primary' },
    pending_reply: { label: '待确认回复', cls: 'pill-warn' },
    replied: { label: '已回复钉钉', cls: 'pill-ok' },
    failed: { label: '失败', cls: 'pill-err' }
  };

  const ui = {
    snapshot: null,
    selectedBot: '',
    draftEdits: {},
    advOpen: false,
    advDraft: null,
    simText: '这是一条钉钉桥接测试消息，请回复“已收到”。',
    busy: false
  };

  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2400);
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  async function callWorker(name, input = {}) {
    if (window.orca && window.orca.plugin && window.orca.plugin.request) {
      const res = await window.orca.plugin.request(name, input);
      return res && typeof res === 'object' && 'output' in res ? res.output : res;
    }
    if (window.orca && window.orca.host && window.orca.host.call) {
      const res = await window.orca.host.call('plugin.request', { name, input });
      return res && typeof res === 'object' && 'output' in res ? res.output : res;
    }
    toast('未检测到 Orca 插件运行时');
    return null;
  }

  function applySnapshot(snap) {
    ui.snapshot = snap;
    if (!snap || !snap.config) return;
    if (!ui.selectedBot) {
      ui.selectedBot = snap.config.targetBot || (snap.env?.bots?.[0]?.name ?? '');
    }
    if (!ui.advDraft) {
      ui.advDraft = {
        chatMode: snap.config.chatMode || 'home',
        autoStart: Boolean(snap.config.autoStart),
        debounceSec: snap.config.debounceSec ?? 8,
        dwsPath: snap.config.dwsPath || '',
        dwsProfile: snap.config.dwsProfile || '',
        orcaCliPath: snap.config.orcaCliPath || '',
        ignoreConversationsText: (snap.config.ignoreConversations || []).join('\n'),
        ignoreSendersText: (snap.config.ignoreSenders || []).join('\n')
      };
    }
  }

  async function refreshState() {
    ui.busy = true;
    render();
    try {
      const snap = await callWorker('state.get', {});
      if (snap) applySnapshot(snap);
    } catch (err) {
      toast(`加载失败: ${err && err.message ? err.message : String(err)}`);
    } finally {
      ui.busy = false;
      render();
    }
  }

  function renderPendingDrafts(snap) {
    const actionable = (snap.drafts || []).filter(d => d.status === 'pending' || d.status === 'failed');
    if (actionable.length === 0) return '';
    return actionable.map(d => {
      const val = Object.prototype.hasOwnProperty.call(ui.draftEdits, d.id)
        ? ui.draftEdits[d.id]
        : d.markdown;
      const isFailed = d.status === 'failed';
      const isSimulated = Boolean(d.simulated);
      const btnLabel = isFailed ? '重试发回钉钉' : (isSimulated ? '模拟完成回复' : '确认发回钉钉');
      return `
        <section class="card card-warn">
          <div class="row">
            <strong>${isFailed ? '回复钉钉失败（可重试）' : '待确认回复钉钉'}</strong>
            <div class="row-wrap">
              ${isSimulated ? `<span class="pill">测试</span>` : ''}
              <span class="pill ${isFailed ? 'pill-err' : 'pill-warn'}">${d.scope === 'group' ? '群聊' : '单聊'} · ${esc(d.senderName || d.targetId)}</span>
            </div>
          </div>
          ${isFailed && d.error ? `<div class="err-text">${esc(d.error)}</div>` : ''}
          <textarea data-draft-id="${esc(d.id)}">${esc(val)}</textarea>
          <div class="row-wrap" style="justify-content:flex-end;">
            <button class="btn btn-danger" data-action="reject-draft" data-id="${esc(d.id)}">忽略</button>
            <button class="btn btn-primary" data-action="approve-draft" data-id="${esc(d.id)}">${btnLabel}</button>
          </div>
        </section>
      `;
    }).join('');
  }

  function renderSetupCard(snap) {
    const env = snap.env || {};
    const cfg = snap.config || {};
    const bots = env.bots || [];
    const defaultProfile = (env.dwsProfiles || []).find(p => p.isDefault) || (env.dwsProfiles || [])[0];
    const identityLabel = env.selfIdentity?.name || (defaultProfile ? (defaultProfile.name || defaultProfile.id) : '');
    const dwsOk = Boolean(env.dwsFound);
    const botOk = Boolean(cfg.targetBot) && env.botToolState === 'attached';

    const toolBadge = !cfg.targetBot
      ? `<span class="pill">未绑定</span>`
      : env.botToolState === 'attached'
        ? `<span class="pill pill-ok">已挂载 dingtalk 工具</span>`
        : env.botToolState === 'stale_url'
          ? `<span class="pill pill-warn">端口已变更，需重绑</span>`
          : env.botToolState === 'error'
            ? `<span class="pill pill-err">检测异常</span>`
            : `<span class="pill pill-warn">待接入</span>`;

    return `
      <section class="card">
        <div class="step">
          <div class="step-head">
            <div class="step-title"><span class="step-num ${dwsOk ? 'ok' : ''}">${dwsOk ? '✓' : '1'}</span>钉钉 dws</div>
            ${dwsOk
              ? `<span class="pill pill-ok">已就绪${identityLabel ? ` · ${esc(identityLabel)}` : ''}</span>`
              : `<span class="pill pill-err">未检测到</span>`}
          </div>
          ${dwsOk
            ? `<div class="muted mono">${esc(env.dwsResolvedPath)}</div>`
            : `<div class="err-text">${esc(env.dwsError || '请先安装官方 dws CLI 并执行 dws auth login')}</div>`}
        </div>

        <hr class="divider" />

        <div class="step">
          <div class="step-head">
            <div class="step-title"><span class="step-num ${botOk ? 'ok' : ''}">${botOk ? '✓' : '2'}</span>绑定 Orca Bot</div>
            ${toolBadge}
          </div>
          ${bots.length === 0
            ? `<div class="muted">未发现本地 Orca Bot。请先在 Orca 左侧栏点 <strong>+ → New bot</strong> 创建一个 Bot（例如「钉钉总管」），再点右上角「刷新」。</div>`
            : `
              <select id="bot-select">
                ${bots.map(b => `<option value="${esc(b.name)}" ${ui.selectedBot === b.name ? 'selected' : ''}>${esc(b.name)}${b.agent ? ` (${esc(b.agent)})` : ''}</option>`).join('')}
              </select>
              <div class="row-wrap">
                <button class="btn btn-primary" data-action="bind-bot">接入该 Bot</button>
                ${cfg.targetBot ? `<button class="btn" data-action="open-bot">打开 Bot 对话</button>` : ''}
              </div>
            `}
          ${env.botToolError ? `<div class="err-text">${esc(env.botToolError)}</div>` : ''}
        </div>

        <hr class="divider" />

        <div class="step">
          <div class="step-head">
            <div class="step-title"><span class="step-num ok">3</span>核心开关（即改即生效）</div>
          </div>
          <div class="row-wrap" style="gap:14px;">
            <label class="check"><input type="checkbox" data-instant="listenDirect" ${cfg.listenDirect ? 'checked' : ''} /><span>单聊</span></label>
            <label class="check"><input type="checkbox" data-instant="listenGroup" ${cfg.listenGroup ? 'checked' : ''} /><span>群聊</span></label>
            <label class="check"><input type="checkbox" data-instant="enableScreenshotDownload" ${cfg.enableScreenshotDownload ? 'checked' : ''} /><span>自动下载消息截图给 Bot</span></label>
          </div>
          <div class="seg" role="group" aria-label="回复方式">
            <button class="${cfg.replyMode === 'confirm' ? 'active' : ''}" data-action="set-reply-mode" data-value="confirm">回复前由我确认</button>
            <button class="${cfg.replyMode === 'auto' ? 'active' : ''}" data-action="set-reply-mode" data-value="auto">Bot 直接回复钉钉</button>
          </div>
        </div>
      </section>
    `;
  }

  function renderDeliveries(snap) {
    const items = (snap.deliveries || []).slice(0, 20);
    return `
      <section class="card">
        <div class="row">
          <strong>最近转发记录 (${(snap.deliveries || []).length})</strong>
          ${items.length > 0 ? `<button class="btn" data-action="clear-deliveries">清空</button>` : ''}
        </div>
        ${items.length === 0
          ? `<div class="empty">暂无消息转发记录。绑定 Bot 后可在下方「高级设置与测试」发一条测试消息。</div>`
          : items.map(item => {
              const meta = DELIVERY_STATUS[item.status] || { label: item.status, cls: '' };
              const imgs = Array.isArray(item.imagePaths) ? item.imagePaths.length : 0;
              return `
                <div class="item">
                  <div class="row">
                    <div class="row-wrap">
                      <span class="pill ${meta.cls}">${esc(meta.label)}</span>
                      <span class="pill">${item.scope === 'group' ? '群聊' : '单聊'}</span>
                      ${imgs > 0 ? `<span class="pill pill-ok">截图 ${imgs} 张</span>` : ''}
                      ${item.simulated ? `<span class="pill">测试</span>` : ''}
                    </div>
                    <span class="muted">${fmtTime(item.createdAt)}</span>
                  </div>
                  <div style="font-weight:600;font-size:12px;">${esc(item.senderName)} → ${esc(item.targetBot)}</div>
                  <div class="muted" style="word-break:break-word;">${esc(item.content)}</div>
                  ${item.error ? `<div class="err-text">${esc(item.error)}</div>` : ''}
                </div>
              `;
            }).join('')}
      </section>
    `;
  }

  function renderAdvanced(snap) {
    const adv = ui.advDraft || {};
    const profiles = snap.env?.dwsProfiles || [];
    const logs = (snap.diagnostics || []).slice(0, 30);
    return `
      <details class="advanced" id="adv-details" ${ui.advOpen ? 'open' : ''}>
        <summary>高级设置与测试</summary>
        <div class="adv-body">
          <div class="item">
            <strong style="font-size:12px;">给当前 Bot 发一条测试消息</strong>
            <textarea id="sim-text">${esc(ui.simText)}</textarea>
            <div class="row" style="justify-content:flex-end;">
              <button class="btn btn-primary" data-action="run-simulate">发送测试消息</button>
            </div>
          </div>

          <label class="field">
            <span>Bot 对话模式</span>
            <select data-adv="chatMode">
              <option value="home" ${adv.chatMode === 'home' ? 'selected' : ''}>进 Bot 主对话 (Home Chat)</option>
              <option value="per-chat" ${adv.chatMode === 'per-chat' ? 'selected' : ''}>按钉钉会话开独立对话</option>
            </select>
          </label>

          <div class="grid-2">
            <label class="field">
              <span>防抖合并窗口（秒）</span>
              <input type="number" min="2" max="120" data-adv="debounceSec" value="${esc(adv.debounceSec)}" />
            </label>
            <label class="check" style="margin-top:18px;">
              <input type="checkbox" data-adv="autoStart" ${adv.autoStart ? 'checked' : ''} />
              <span>打开 Orca 自动监听</span>
            </label>
          </div>

          <div class="grid-2">
            <label class="field">
              <span>自定义 dws 路径（留空自动探测）</span>
              <input type="text" data-adv="dwsPath" placeholder="留空自动查找" value="${esc(adv.dwsPath)}" />
            </label>
            <label class="field">
              <span>自定义 orca 路径（留空默认）</span>
              <input type="text" data-adv="orcaCliPath" placeholder="留空自动查找" value="${esc(adv.orcaCliPath)}" />
            </label>
          </div>
          ${snap.env?.orcaCliResolvedPath ? `<div class="muted mono" style="word-break:break-all;">当前检测到的 orca CLI: ${esc(snap.env.orcaCliResolvedPath)}</div>` : ''}

          <label class="field">
            <span>DWS 账号 Profile（留空使用默认账号）</span>
            <input type="text" data-adv="dwsProfile" placeholder="留空使用默认" value="${esc(adv.dwsProfile)}" list="dws-profiles" />
            <datalist id="dws-profiles">
              ${profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
            </datalist>
          </label>

          <label class="field">
            <span>忽略会话 ID（每行一个）</span>
            <textarea data-adv="ignoreConversationsText">${esc(adv.ignoreConversationsText)}</textarea>
          </label>

          <label class="field">
            <span>忽略发送人（每行一个）</span>
            <textarea data-adv="ignoreSendersText">${esc(adv.ignoreSendersText)}</textarea>
          </label>

          <button class="btn btn-primary" data-action="save-advanced">保存高级设置</button>

          <div class="step">
            <div class="muted" style="font-weight:600;">诊断日志 (${logs.length})</div>
            <div class="log-list">
              ${logs.length === 0
                ? `<div class="muted">暂无日志</div>`
                : logs.map(l => `<div class="log-row"><span class="muted">${fmtTime(l.timestamp)} [${esc(l.stage)}]</span> ${esc(l.message)}</div>`).join('')}
            </div>
          </div>
        </div>
      </details>
    `;
  }

  function render() {
    const app = document.getElementById('app');
    if (!app) return;
    const snap = ui.snapshot;
    if (!snap) {
      app.innerHTML = `<div class="content"><div class="empty">${ui.busy ? '正在连接 oneinone 后台…' : '未加载到状态，请稍后重试。'}</div></div>`;
      return;
    }
    const running = Boolean(snap.listener?.running);
    const botLabel = snap.config?.targetBot ? `已绑定：${snap.config.targetBot}` : '尚未绑定 Bot';
    const subStatus = running ? '监听中' : '未启动';

    app.innerHTML = `
      <header class="header">
        <div class="brand">
          <span class="logo">钉</span>
          <div style="min-width:0;">
            <div class="title">oneinone 钉钉 Bot 桥接</div>
            <div class="subtitle">${esc(botLabel)} · ${subStatus}</div>
          </div>
        </div>
        <div class="actions">
          <button class="btn" data-action="refresh">刷新</button>
          <button class="btn ${running ? 'btn-danger' : 'btn-primary'}" data-action="toggle-listener">${running ? '停止监听' : '启动监听'}</button>
        </div>
      </header>
      <main class="content">
        ${renderPendingDrafts(snap)}
        ${renderSetupCard(snap)}
        ${renderDeliveries(snap)}
        ${renderAdvanced(snap)}
      </main>
    `;

    const advEl = document.getElementById('adv-details');
    if (advEl) {
      advEl.addEventListener('toggle', () => {
        ui.advOpen = advEl.open;
      });
    }
  }

  document.addEventListener('input', e => {
    const el = e.target;
    if (el.dataset.draftId) {
      ui.draftEdits[el.dataset.draftId] = el.value;
    } else if (el.dataset.adv && ui.advDraft) {
      ui.advDraft[el.dataset.adv] = el.type === 'checkbox' ? el.checked : (el.type === 'number' ? Number(el.value) : el.value);
    } else if (el.id === 'sim-text') {
      ui.simText = el.value;
    }
  });

  document.addEventListener('change', async e => {
    const el = e.target;
    if (el.id === 'bot-select') {
      ui.selectedBot = el.value;
    } else if (el.dataset.adv && ui.advDraft) {
      ui.advDraft[el.dataset.adv] = el.type === 'checkbox' ? el.checked : (el.type === 'number' ? Number(el.value) : el.value);
    } else if (el.dataset.instant) {
      const key = el.dataset.instant;
      const val = Boolean(el.checked);
      try {
        const snap = await callWorker('config.save', { [key]: val });
        if (snap) applySnapshot(snap);
        render();
      } catch (err) {
        toast(`保存失败: ${err && err.message ? err.message : String(err)}`);
      }
    }
  });

  document.addEventListener('click', async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    try {
      if (action === 'refresh') {
        const snap = await callWorker('env.refresh', {});
        if (snap) applySnapshot(snap);
        toast('已刷新 dws 与 Orca Bot 状态');
        render();
      } else if (action === 'toggle-listener') {
        const snap = await callWorker('listener.toggle', {});
        if (snap) applySnapshot(snap);
        toast(snap && snap.listener?.running ? '钉钉监听已启动' : '钉钉监听已停止');
        render();
      } else if (action === 'bind-bot') {
        const sel = document.getElementById('bot-select');
        const botName = sel ? sel.value : ui.selectedBot;
        if (!botName) {
          toast('请先选择一个 Bot');
          return;
        }
        const snap = await callWorker('bot.bind', { botName });
        if (snap) {
          ui.selectedBot = botName;
          applySnapshot(snap);
        }
        toast(`已将 dingtalk 工具挂载到「${botName}」`);
        render();
      } else if (action === 'open-bot') {
        await callWorker('bot.open', {});
      } else if (action === 'set-reply-mode') {
        const mode = btn.dataset.value === 'auto' ? 'auto' : 'confirm';
        const snap = await callWorker('config.save', { replyMode: mode });
        if (snap) applySnapshot(snap);
        toast(mode === 'auto' ? '已切换为：Bot 直接回复钉钉' : '已切换为：回复前由我确认');
        render();
      } else if (action === 'approve-draft') {
        const draftMeta = (ui.snapshot?.drafts || []).find(d => d.id === id);
        const markdown = Object.prototype.hasOwnProperty.call(ui.draftEdits, id) ? ui.draftEdits[id] : undefined;
        const snap = await callWorker('draft.approve', { draftId: id, markdown });
        delete ui.draftEdits[id];
        if (snap) applySnapshot(snap);
        toast(draftMeta && draftMeta.simulated ? '测试消息模拟回发完成（未向真实钉钉发送）' : '已发送回复到钉钉');
        render();
      } else if (action === 'reject-draft') {
        const snap = await callWorker('draft.reject', { draftId: id });
        delete ui.draftEdits[id];
        if (snap) applySnapshot(snap);
        toast('已忽略该草稿');
        render();
      } else if (action === 'clear-deliveries') {
        const snap = await callWorker('deliveries.clear', {});
        if (snap) applySnapshot(snap);
        toast('已清空历史记录');
        render();
      } else if (action === 'run-simulate') {
        const snap = await callWorker('simulate.send', { scope: 'group', senderName: '测试同事', text: ui.simText });
        if (snap) applySnapshot(snap);
        toast('测试消息已发送给 Bot');
        render();
      } else if (action === 'save-advanced') {
        const a = ui.advDraft || {};
        const patch = {
          chatMode: a.chatMode === 'per-chat' ? 'per-chat' : 'home',
          autoStart: Boolean(a.autoStart),
          debounceSec: Number(a.debounceSec) || 8,
          dwsPath: String(a.dwsPath || '').trim(),
          dwsProfile: String(a.dwsProfile || '').trim(),
          orcaCliPath: String(a.orcaCliPath || '').trim(),
          ignoreConversations: String(a.ignoreConversationsText || '').split('\n').map(x => x.trim()).filter(Boolean),
          ignoreSenders: String(a.ignoreSendersText || '').split('\n').map(x => x.trim()).filter(Boolean)
        };
        const snap = await callWorker('config.save', patch);
        if (snap) applySnapshot(snap);
        toast('高级设置已保存');
        render();
      }
    } catch (err) {
      toast(`操作失败: ${err && err.message ? err.message : String(err)}`);
    }
  });

  if (window.orca && window.orca.plugin && window.orca.plugin.on) {
    window.orca.plugin.on('oneinone.state', snap => {
      if (snap) {
        applySnapshot(snap);
        render();
      }
    });
  }

  if (window.orca && window.orca.on) {
    window.orca.on('theme', theme => {
      const mode = theme && typeof theme === 'object' ? theme.mode : theme;
      document.documentElement.classList.toggle('light', mode === 'light');
    });
  }

  refreshState();
})();
