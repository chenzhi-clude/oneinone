(() => {
  'use strict';

  const DELIVERY_STATUS = {
    delivered: { label: '已转交 Bot', cls: 'pill-primary' },
    pending_reply: { label: '待确认回复', cls: 'pill-warn' },
    replied: { label: '已回复钉钉', cls: 'pill-ok' },
    failed: { label: '失败', cls: 'pill-err' }
  };

  const STREAM_STATUS = {
    stopped: { label: '未启动', dot: '' },
    starting: { label: '启动中', dot: 'dot-warn' },
    ready: { label: '监听中', dot: 'dot-ok' },
    reconnecting: { label: '重连中', dot: 'dot-warn' },
    cooldown: { label: '冷却中', dot: 'dot-err' },
    error: { label: '异常', dot: 'dot-err' }
  };

  const ICONS = {
    logo: `<svg viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="obg" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#0f766e"/>
          <stop offset="100%" stop-color="#0d9488"/>
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill="url(#obg)"/>
      <path d="M18 20C18 16.69 20.69 14 24 14H40C43.31 14 46 16.69 46 20V33C46 36.31 43.31 39 40 39H31L22 47V39H24C20.69 39 18 36.31 18 33V20Z" fill="#ffffff"/>
      <path d="M25.5 26.5H38.5M38.5 26.5L34.5 22.5M38.5 26.5L34.5 30.5" stroke="#0f766e" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="48" cy="46" r="9.5" fill="#0f172a"/>
      <circle cx="48" cy="46" r="8.2" stroke="#5eead4" stroke-width="1.5"/>
      <circle cx="45" cy="46" r="1.6" fill="#5eead4"/>
      <circle cx="51" cy="46" r="1.6" fill="#5eead4"/>
    </svg>`,
    refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>`,
    play: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5v14l11-7z"/></svg>`,
    stop: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`,
    inbox: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>`
  };

  const ui = {
    snapshot: null,
    tab: 'overview', // overview | deliveries | advanced | guide
    selectedBot: '',
    draftEdits: {},
    advDraft: null,
    simScope: 'group',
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
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2600);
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

  async function copyText(text, label = '已复制到剪贴板') {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        toast(label);
        return;
      }
    } catch {
      // fallback below
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(label);
    } catch {
      toast('复制失败，请手动选中复制');
    }
  }

  function cmdBlock(command) {
    return `
      <div class="cmd-row">
        <code>${esc(command)}</code>
        <button class="copy-btn" data-copy="${esc(command)}">复制</button>
      </div>
    `;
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
        <section class="card ${isFailed ? 'card-err' : 'card-warn'}">
          <div class="card-head">
            <strong class="card-title">
              <span class="dot ${isFailed ? 'dot-err' : 'dot-warn'}"></span>
              ${isFailed ? '回复钉钉失败（可重试）' : '待确认回复钉钉'}
            </strong>
            <div class="row-wrap">
              ${isSimulated ? `<span class="pill">测试</span>` : ''}
              <span class="pill ${isFailed ? 'pill-err' : 'pill-warn'}">${d.scope === 'group' ? '群聊' : '单聊'} · ${esc(d.senderName || d.targetId)}</span>
            </div>
          </div>
          ${isFailed && d.error ? `
            <div class="err-box mono">${esc(d.error)}</div>
          ` : ''}
          <textarea data-draft-id="${esc(d.id)}" placeholder="编辑将要发回钉钉的 Markdown 正文">${esc(val)}</textarea>
          <div class="row-wrap" style="justify-content:space-between;">
            <div>
              ${isFailed && d.error ? `<button class="btn btn-sm" data-copy="${esc(d.error)}">复制报错</button>` : ''}
            </div>
            <div class="row-wrap">
              <button class="btn btn-danger" data-action="reject-draft" data-id="${esc(d.id)}">忽略</button>
              <button class="btn btn-primary" data-action="approve-draft" data-id="${esc(d.id)}">${btnLabel}</button>
            </div>
          </div>
        </section>
      `;
    }).join('');
  }

  function renderTabs(snap) {
    const deliveryCount = (snap.deliveries || []).length;
    const tabs = [
      { id: 'overview', label: '概览' },
      { id: 'deliveries', label: '记录', count: deliveryCount || null },
      { id: 'advanced', label: '高级' },
      { id: 'guide', label: '说明' }
    ];
    return `
      <nav class="tabs" role="tablist" aria-label="面板切换">
        ${tabs.map(t => `
          <button
            class="tab-btn ${ui.tab === t.id ? 'active' : ''}"
            role="tab"
            aria-selected="${ui.tab === t.id ? 'true' : 'false'}"
            data-action="switch-tab"
            data-tab="${t.id}"
          >
            <span>${t.label}</span>
            ${t.count ? `<span class="tab-count">${t.count}</span>` : ''}
          </button>
        `).join('')}
      </nav>
    `;
  }

  function renderStreamStrip(snap) {
    const cfg = snap.config || {};
    const direct = snap.listener?.direct || { state: 'stopped' };
    const group = snap.listener?.group || { state: 'stopped' };
    const renderOne = (label, enabled, st) => {
      const meta = !enabled
        ? { label: '已关闭', dot: '' }
        : (STREAM_STATUS[st.state] || STREAM_STATUS.stopped);
      return `
        <div class="stream-chip" title="${esc(st.lastError || meta.label)}">
          <span class="stream-label"><span class="dot ${meta.dot}"></span>${label}</span>
          <span class="stream-val">${esc(meta.label)}</span>
        </div>
      `;
    };
    return `
      <div class="status-strip">
        ${renderOne('单聊流', Boolean(cfg.listenDirect), direct)}
        ${renderOne('群聊流', Boolean(cfg.listenGroup), group)}
      </div>
    `;
  }

  function renderOverview(snap) {
    const env = snap.env || {};
    const cfg = snap.config || {};
    const bots = env.bots || [];
    const defaultProfile = (env.dwsProfiles || []).find(p => p.isDefault) || (env.dwsProfiles || [])[0];
    const identityLabel = env.selfIdentity?.name || (defaultProfile ? (defaultProfile.name || defaultProfile.id) : '');
    const dwsOk = Boolean(env.dwsFound);
    const botOk = Boolean(cfg.targetBot) && env.botToolState === 'attached';
    const readyToListen = dwsOk && botOk && (cfg.listenDirect || cfg.listenGroup);

    const toolBadge = !cfg.targetBot
      ? `<span class="pill">未绑定</span>`
      : env.botToolState === 'attached'
        ? `<span class="pill pill-ok">已挂载 MCP</span>`
        : env.botToolState === 'stale_url'
          ? `<span class="pill pill-warn">端口已变，需重绑</span>`
          : env.botToolState === 'error'
            ? `<span class="pill pill-err">检测异常</span>`
            : `<span class="pill pill-warn">待接入</span>`;

    return `
      ${renderStreamStrip(snap)}

      <section class="card">
        <div class="stepper">
          <div class="step-row">
            <div class="step-rail">
              <span class="step-num ${dwsOk ? 'ok' : 'warn'}">${dwsOk ? '✓' : '1'}</span>
            </div>
            <div class="step-body">
              <div class="step-head">
                <span class="step-title">钉钉 dws CLI</span>
                ${dwsOk
                  ? `<span class="pill pill-ok">已就绪${identityLabel ? ` · ${esc(identityLabel)}` : ''}</span>`
                  : `<span class="pill pill-err">未检测到</span>`}
              </div>
              ${dwsOk
                ? `<div class="path-box mono">${esc(env.dwsResolvedPath)}</div>`
                : `
                  <div class="err-box">${esc(env.dwsError || '请先安装官方 dws CLI 并登录钉钉账号')}</div>
                  ${cmdBlock('dws auth login')}
                `}
            </div>
          </div>

          <div class="step-row">
            <div class="step-rail">
              <span class="step-num ${botOk ? 'ok' : ''}">${botOk ? '✓' : '2'}</span>
            </div>
            <div class="step-body">
              <div class="step-head">
                <span class="step-title">绑定 Orca Bot</span>
                ${toolBadge}
              </div>
              ${bots.length === 0
                ? `<div class="hint">未发现本地 Bot。请先在 Orca 左侧栏点击 <strong>+ → New bot</strong> 创建一个 Bot（如「钉钉总管」），再点右上角刷新。</div>`
                : `
                  <select id="bot-select" aria-label="选择 Orca Bot">
                    ${bots.map(b => `<option value="${esc(b.name)}" ${ui.selectedBot === b.name ? 'selected' : ''}>${esc(b.name)}${b.agent ? ` (${esc(b.agent)})` : ''}</option>`).join('')}
                  </select>
                  <div class="row-wrap">
                    <button class="btn btn-primary" data-action="bind-bot">接入该 Bot</button>
                    ${cfg.targetBot ? `<button class="btn" data-action="open-bot">打开对话</button>` : ''}
                  </div>
                `}
              ${env.botToolError ? `<div class="err-box mono">${esc(env.botToolError)}</div>` : ''}
            </div>
          </div>

          <div class="step-row">
            <div class="step-rail">
              <span class="step-num ${readyToListen ? 'ok' : ''}">${readyToListen ? '✓' : '3'}</span>
            </div>
            <div class="step-body">
              <div class="step-head">
                <span class="step-title">监听范围与回复模式</span>
                <span class="hint">即改即生效</span>
              </div>
              <div class="chip-group">
                <label class="toggle-chip ${cfg.listenDirect ? 'on' : ''}">
                  <input type="checkbox" data-instant="listenDirect" ${cfg.listenDirect ? 'checked' : ''} />
                  <span>单聊消息</span>
                </label>
                <label class="toggle-chip ${cfg.listenGroup ? 'on' : ''}">
                  <input type="checkbox" data-instant="listenGroup" ${cfg.listenGroup ? 'checked' : ''} />
                  <span>群聊消息</span>
                </label>
                <label class="toggle-chip ${cfg.enableScreenshotDownload ? 'on' : ''}">
                  <input type="checkbox" data-instant="enableScreenshotDownload" ${cfg.enableScreenshotDownload ? 'checked' : ''} />
                  <span>自动下载截图</span>
                </label>
              </div>
              <div class="seg" role="group" aria-label="回复方式">
                <button class="${cfg.replyMode === 'confirm' ? 'active' : ''}" data-action="set-reply-mode" data-value="confirm">回复前由我确认</button>
                <button class="${cfg.replyMode === 'auto' ? 'active' : ''}" data-action="set-reply-mode" data-value="auto">Bot 直接回复钉钉</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div class="quick-bar">
        <span class="muted">${cfg.targetBot ? '已就绪？可发测试消息验证链路' : '完成第 1、2 步后点击右上角启动监听'}</span>
        <div class="row-wrap">
          ${cfg.targetBot ? `<button class="btn btn-sm" data-action="switch-tab" data-tab="advanced">测试</button>` : ''}
          <button class="btn btn-sm" data-action="switch-tab" data-tab="guide">使用说明</button>
        </div>
      </div>
    `;
  }

  function renderDeliveries(snap) {
    const items = (snap.deliveries || []).slice(0, 30);
    return `
      <section class="card">
        <div class="card-head">
          <strong class="card-title">最近转发记录 (${(snap.deliveries || []).length})</strong>
          ${items.length > 0 ? `<button class="btn btn-sm" data-action="clear-deliveries">清空</button>` : ''}
        </div>
        ${items.length === 0
          ? `
            <div class="empty">
              <div class="empty-icon">${ICONS.inbox}</div>
              <div>暂无转发记录</div>
              <div class="hint">绑定 Bot 后，可去「高级」页发一条测试消息验证。</div>
              <button class="btn btn-sm" data-action="switch-tab" data-tab="advanced">前往测试</button>
            </div>
          `
          : `
            <div class="item-list">
              ${items.map(item => {
                const meta = DELIVERY_STATUS[item.status] || { label: item.status, cls: '' };
                const imgs = Array.isArray(item.imagePaths) ? item.imagePaths.length : 0;
                return `
                  <div class="item">
                    <div class="row">
                      <div class="row-wrap">
                        <span class="pill ${meta.cls}">${esc(meta.label)}</span>
                        <span class="pill">${item.scope === 'group' ? '群聊' : '单聊'}</span>
                        ${imgs > 0 ? `<span class="pill pill-ok">截图 ${imgs}</span>` : ''}
                        ${item.simulated ? `<span class="pill">测试</span>` : ''}
                      </div>
                      <span class="hint mono">${fmtTime(item.createdAt)}</span>
                    </div>
                    <div class="item-route">
                      <span>${esc(item.senderName)}</span>
                      <span class="arrow">→</span>
                      <span>${esc(item.targetBot)}</span>
                    </div>
                    <div class="item-body">${esc(item.content)}</div>
                    ${item.error ? `<div class="err-box mono">${esc(item.error)}</div>` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          `}
      </section>
    `;
  }

  function renderAdvanced(snap) {
    const adv = ui.advDraft || {};
    const profiles = snap.env?.dwsProfiles || [];
    const logs = (snap.diagnostics || []).slice(0, 40);
    const logText = logs
      .map(l => `${fmtTime(l.timestamp)} [${l.level}/${l.stage}] ${l.message}`)
      .join('\n');

    return `
      <section class="card">
        <div class="card-head">
          <strong class="card-title">发送测试消息</strong>
          <span class="hint">仅转发给 Bot，不发真实钉钉</span>
        </div>
        <div class="seg" role="group" aria-label="测试会话类型">
          <button class="${ui.simScope === 'group' ? 'active' : ''}" data-action="set-sim-scope" data-value="group">模拟群聊</button>
          <button class="${ui.simScope === 'direct' ? 'active' : ''}" data-action="set-sim-scope" data-value="direct">模拟单聊</button>
        </div>
        <textarea id="sim-text" placeholder="输入测试消息内容">${esc(ui.simText)}</textarea>
        <div class="row" style="justify-content:flex-end;">
          <button class="btn btn-primary" data-action="run-simulate">发送给当前 Bot</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <strong class="card-title">进阶参数</strong>
          <span class="hint">修改后点保存生效</span>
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
            <span>启动 Orca 自动监听</span>
          </label>
        </div>

        <div class="grid-2">
          <label class="field">
            <span>自定义 dws 路径</span>
            <input type="text" data-adv="dwsPath" placeholder="留空自动探测" value="${esc(adv.dwsPath)}" />
          </label>
          <label class="field">
            <span>自定义 orca 路径</span>
            <input type="text" data-adv="orcaCliPath" placeholder="留空自动探测" value="${esc(adv.orcaCliPath)}" />
          </label>
        </div>
        ${snap.env?.orcaCliResolvedPath ? `<div class="path-box mono">orca CLI: ${esc(snap.env.orcaCliResolvedPath)}</div>` : ''}

        <label class="field">
          <span>DWS 账号 Profile（留空使用默认）</span>
          <input type="text" data-adv="dwsProfile" placeholder="留空使用默认账号" value="${esc(adv.dwsProfile)}" list="dws-profiles" />
          <datalist id="dws-profiles">
            ${profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
          </datalist>
        </label>

        <label class="field">
          <span>忽略会话 ID（每行一个）</span>
          <textarea data-adv="ignoreConversationsText" placeholder="例如 cid_xxx">${esc(adv.ignoreConversationsText)}</textarea>
        </label>

        <label class="field">
          <span>忽略发送人（姓名或 ID，每行一个）</span>
          <textarea data-adv="ignoreSendersText" placeholder="例如 张三">${esc(adv.ignoreSendersText)}</textarea>
        </label>

        <button class="btn btn-primary" data-action="save-advanced">保存高级设置</button>
      </section>

      <section class="card">
        <div class="card-head">
          <strong class="card-title">诊断日志 (${logs.length})</strong>
          ${logs.length > 0 ? `<button class="btn btn-sm" data-copy="${esc(logText)}">复制全部</button>` : ''}
        </div>
        <div class="log-list">
          ${logs.length === 0
            ? `<div class="muted" style="text-align:center;padding:8px 0;">暂无日志</div>`
            : logs.map(l => {
                const dotCls = l.level === 'error' ? 'dot-err' : l.level === 'warn' ? 'dot-warn' : 'dot-ok';
                return `
                  <div class="log-row">
                    <span class="dot ${dotCls}"></span>
                    <div><span class="log-meta mono">${fmtTime(l.timestamp)} [${esc(l.stage)}]</span>${esc(l.message)}</div>
                  </div>
                `;
              }).join('')}
        </div>
      </section>
    `;
  }

  function renderGuide() {
    return `
      <section class="card">
        <strong class="card-title">3 步快速上手</strong>
        <ol class="guide-list">
          <li><strong>准备 dws CLI</strong>：先在本机安装钉钉官方 <code>dws</code> 并登录，面板第 1 步显示「已就绪」即可。</li>
          <li><strong>绑定 Orca Bot</strong>：在 Orca 左侧栏创建一个 Bot（如「钉钉总管」），回到「概览」选择它并点击 <strong>接入该 Bot</strong>，插件会自动启动本地回环 MCP 并挂载 <code>dingtalk</code> 工具。</li>
          <li><strong>开启监听</strong>：勾选需要的会话范围（单聊 / 群聊 / 自动下载截图），选择回复模式，点击右上角 <strong>启动</strong>。</li>
        </ol>
        ${cmdBlock('dws auth login')}
      </section>

      <section class="card">
        <strong class="card-title">回复与对话模式</strong>
        <div class="mode-table">
          <div class="mode-row">
            <strong>回复前由我确认（推荐）</strong>
            <span class="hint">Bot 调用 <code>dingtalk_reply</code> 后不会立刻发送，而是在本面板顶部弹出可编辑草稿，点确认才回发钉钉。</span>
          </div>
          <div class="mode-row">
            <strong>Bot 直接回复钉钉</strong>
            <span class="hint">Bot 处理完毕后自动通过 <code>dws</code> 回发给原单聊或原群聊，适合已验证稳定的场景。</span>
          </div>
          <div class="mode-row">
            <strong>对话模式（在「高级」切换）</strong>
            <span class="hint">「进 Bot 主对话」集中处理所有消息；「按钉钉会话开独立对话」会为每个群/单聊维持独立上下文。</span>
          </div>
        </div>
      </section>

      <section class="card">
        <strong class="card-title">如何自动更新</strong>
        <div class="hint">
          本插件已公开并接入 Orca 社区 Catalog。从社区目录安装后，Orca 会自动检测新版本并提示/静默更新；若此前通过 Git URL 安装，卸载旧副本并从社区目录重装一次即可。也可以随时用 CLI 原地升级（Linux 请用 <code>orca-ide</code>）：
        </div>
        ${cmdBlock('orca plugin update chenzhi-clude.dingtalk')}
      </section>

      <section class="card">
        <strong class="card-title">常见问题排查</strong>

        <details class="faq">
          <summary>回复钉钉报「参数错误」怎么办？</summary>
          <div class="faq-body">
            <div>1. 升级到最新版本（<code>v0.2.4+</code> 已修复 D 版本 <code>openDingTalkId</code> 校验与单聊伪会话 ID 误传 <code>--group</code> 的问题）。</div>
            <div>2. 若回复正文中包含 <code>@all</code> 或 <code>@D...</code>，<code>dws</code> 会因未显式声明 <code>--at-*</code> 参数而拒绝发送。</div>
            <div>3. 到「高级 → 诊断日志」复制完整报错（已包含脱敏路由与 <code>details</code>），检查 <code>dws --version</code> 是否为最新。</div>
            ${cmdBlock('dws --version')}
          </div>
        </details>

        <details class="faq">
          <summary>收不到钉钉消息，或只收到部分消息？</summary>
          <div class="faq-body">
            <div>• 检查「概览」顶部单聊流/群聊流是否为绿色「监听中」。</div>
            <div>• 自己发出的消息、「收到/好的/OK」等低信息量确认词会被自动过滤。</div>
            <div>• 检查「高级 → 忽略会话/发送人」是否误填。</div>
          </div>
        </details>

        <details class="faq">
          <summary>未检测到 dws 或找不到 Orca Bot？</summary>
          <div class="faq-body">
            <div>• 在「高级」手动填写 <code>dws</code> 或 <code>orca</code> 的绝对路径并保存，再点右上角刷新。</div>
            <div>• 若提示「端口已变，需重绑」，重新点击一次「接入该 Bot」即可自动更新 MCP 地址。</div>
          </div>
        </details>
      </section>
    `;
  }

  function render() {
    const app = document.getElementById('app');
    if (!app) return;
    const snap = ui.snapshot;
    if (!snap) {
      app.innerHTML = `<div class="content"><div class="empty">${ui.busy ? '正在连接后台服务…' : '暂未加载到状态，请稍后刷新重试。'}</div></div>`;
      return;
    }

    const running = Boolean(snap.listener?.running);
    const hasCooldown =
      snap.listener?.direct?.state === 'cooldown' ||
      snap.listener?.group?.state === 'cooldown';
    const hasErr =
      snap.listener?.direct?.state === 'error' ||
      snap.listener?.group?.state === 'error';
    const headerDot = hasCooldown || hasErr ? 'dot-err' : (running ? 'dot-ok' : '');
    const statusText = hasCooldown
      ? '冷却保护中'
      : hasErr
        ? '监听异常'
        : running
          ? '监听中'
          : '未启动';
    const botLabel = snap.config?.targetBot ? `${snap.config.targetBot}` : '未绑定 Bot';

    let bodyHtml = '';
    if (ui.tab === 'deliveries') bodyHtml = renderDeliveries(snap);
    else if (ui.tab === 'advanced') bodyHtml = renderAdvanced(snap);
    else if (ui.tab === 'guide') bodyHtml = renderGuide();
    else bodyHtml = renderOverview(snap);

    app.innerHTML = `
      <header class="header">
        <div class="brand">
          <span class="logo">${ICONS.logo}</span>
          <div class="brand-text">
            <div class="title">钉钉 Bot 桥接</div>
            <div class="subtitle">
              <span class="dot ${headerDot}"></span>
              <span>${esc(statusText)} · ${esc(botLabel)}</span>
            </div>
          </div>
        </div>
        <div class="actions">
          <button class="btn btn-icon" data-action="refresh" title="刷新 dws 与 Bot 状态" aria-label="刷新">${ICONS.refresh}</button>
          <button class="btn ${running ? 'btn-danger' : 'btn-primary'}" data-action="toggle-listener">
            ${running ? ICONS.stop : ICONS.play}
            <span>${running ? '停止' : '启动'}</span>
          </button>
        </div>
      </header>
      <main class="content">
        ${renderPendingDrafts(snap)}
        ${renderTabs(snap)}
        ${bodyHtml}
      </main>
    `;
  }

  document.addEventListener('input', e => {
    const el = e.target;
    if (el.dataset.draftId) {
      ui.draftEdits[el.dataset.draftId] = el.value;
    } else if (el.dataset.adv && ui.advDraft) {
      ui.advDraft[el.dataset.adv] = el.type === 'checkbox'
        ? el.checked
        : (el.type === 'number' ? Number(el.value) : el.value);
    } else if (el.id === 'sim-text') {
      ui.simText = el.value;
    }
  });

  document.addEventListener('change', async e => {
    const el = e.target;
    if (el.id === 'bot-select') {
      ui.selectedBot = el.value;
    } else if (el.dataset.adv && ui.advDraft) {
      ui.advDraft[el.dataset.adv] = el.type === 'checkbox'
        ? el.checked
        : (el.type === 'number' ? Number(el.value) : el.value);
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
    const copyEl = e.target.closest('[data-copy]');
    if (copyEl) {
      await copyText(copyEl.dataset.copy || '');
      return;
    }

    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    try {
      if (action === 'switch-tab') {
        const nextTab = btn.dataset.tab;
        if (nextTab && nextTab !== ui.tab) {
          ui.tab = nextTab;
          render();
        }
      } else if (action === 'set-sim-scope') {
        ui.simScope = btn.dataset.value === 'direct' ? 'direct' : 'group';
        render();
      } else if (action === 'refresh') {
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
        const snap = await callWorker('simulate.send', {
          scope: ui.simScope,
          senderName: '测试同事',
          text: ui.simText
        });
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
    window.orca.plugin.on('dingtalk.state', snap => {
      if (snap) {
        applySnapshot(snap);
        const ae = document.activeElement;
        const isEditing =
          ae &&
          (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.tagName === 'SELECT') &&
          ae.type !== 'checkbox';
        if (!isEditing) render();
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
