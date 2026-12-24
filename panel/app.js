(() => {
  'use strict';

  const KIND_LABELS = {
    'data-check': '数据核查',
    'ops-action': '执行操作',
    'dev-feature': '项目开发',
    'bug-fix': '修复 Bug'
  };

  const STATUS_META = {
    awaiting_exec_approval: { label: '待批执行', cls: 'pill-warn' },
    dispatched: { label: '执行中', cls: 'pill-primary' },
    blocked: { label: '待处理', cls: 'pill-warn' },
    awaiting_reply_approval: { label: '待审回复', cls: 'pill-warn' },
    completed: { label: '已闭环', cls: 'pill-ok' },
    rejected: { label: '已忽略', cls: '' },
    failed: { label: '失败', cls: 'pill-err' }
  };

  const STREAM_META = {
    stopped: { label: '已停止', cls: '' },
    starting: { label: '启动中', cls: 'pill-warn' },
    ready: { label: '已就绪', cls: 'pill-ok' },
    reconnecting: { label: '重连中', cls: 'pill-warn' },
    error: { label: '异常', cls: 'pill-err' },
    cooldown: { label: '冷却保护', cls: 'pill-err' }
  };

  const ui = {
    tab: 'inbox',
    inboxFilter: 'all',
    snapshot: null,
    draftReplies: {},
    routeDraft: null,
    aliasDraft: { keyword: '', projectId: '' },
    simDraft: { scope: 'group', senderName: '测试同事', text: '帮忙核查一下昨天订单支付金额差异，另外 order-api 登录接口报 500 超时需要修复' },
    settingsDraft: null,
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

  function escapeHtml(s) {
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
    if (!window.orca || !window.orca.plugin || !window.orca.plugin.request) {
      toast('未检测到 Orca 插件运行时');
      return null;
    }
    const res = await window.orca.plugin.request(name, input);
    if (res && typeof res === 'object' && 'output' in res) return res.output;
    return res;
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

  function applySnapshot(snap) {
    ui.snapshot = snap;
    if (!ui.routeDraft && snap && snap.config) {
      ui.routeDraft = JSON.parse(JSON.stringify(snap.config.routes));
    }
    if (!ui.settingsDraft && snap && snap.config) {
      ui.settingsDraft = {
        dwsPath: snap.config.dwsPath,
        dwsProfile: snap.config.dwsProfile,
        orcaCliPath: snap.config.orcaCliPath,
        listenDirect: snap.config.listenDirect,
        listenGroup: snap.config.listenGroup,
        debounceSec: snap.config.debounceSec,
        autoStartListener: snap.config.autoStartListener,
        enableReadOnlyGuardrail: snap.config.enableReadOnlyGuardrail,
        triageMode: snap.config.triageMode || 'orca-agent',
        triageOrcaAgent: snap.config.triageOrcaAgent || 'claude',
        triageOrcaModel: snap.config.triageOrcaModel || '',
        triageWorkspaceId: snap.config.triageWorkspaceId || '',
        enableScreenshotDownload: snap.config.enableScreenshotDownload !== false,
        maxImagesPerBatch: snap.config.maxImagesPerBatch || 6,
        triageBaseUrl: snap.config.triageBaseUrl,
        triageModel: snap.config.triageModel,
        meContext: snap.config.meContext,
        ignoreConversationsText: (snap.config.ignoreConversations || []).join('\n'),
        ignoreSendersText: (snap.config.ignoreSenders || []).join('\n'),
        replyCooldownSec: snap.config.replyCooldownSec,
        dailyAutoReplyLimit: snap.config.dailyAutoReplyLimit,
        apiKey: ''
      };
    }
  }

  const TRIAGE_ENGINE_LABELS = {
    'orca-agent': 'Orca订阅',
    llm: 'API',
    heuristic: '规则'
  };

  function renderInbox(snap) {
    const tasks = (snap.tasks || []).filter(t => {
      if (ui.inboxFilter === 'pending') return t.status === 'awaiting_exec_approval' || t.status === 'awaiting_reply_approval' || t.status === 'blocked';
      if (ui.inboxFilter === 'active') return t.status === 'dispatched';
      if (ui.inboxFilter === 'done') return t.status === 'completed' || t.status === 'rejected' || t.status === 'failed';
      return true;
    });

    const bar = `
      <div class="row">
        <div class="filter-bar">
          <button class="filter-btn ${ui.inboxFilter === 'all' ? 'active' : ''}" data-action="filter-inbox" data-value="all">全部 (${snap.counts.total})</button>
          <button class="filter-btn ${ui.inboxFilter === 'pending' ? 'active' : ''}" data-action="filter-inbox" data-value="pending">待审批 (${snap.counts.pendingApproval})</button>
          <button class="filter-btn ${ui.inboxFilter === 'active' ? 'active' : ''}" data-action="filter-inbox" data-value="active">执行中 (${snap.counts.active})</button>
          <button class="filter-btn ${ui.inboxFilter === 'done' ? 'active' : ''}" data-action="filter-inbox" data-value="done">已闭环 (${snap.counts.finished})</button>
        </div>
        ${snap.counts.finished > 0 ? `<button class="btn" data-action="clear-finished">清理</button>` : ''}
      </div>
    `;

    if (tasks.length === 0) {
      return `${bar}<div class="empty">暂无匹配事务单。可在「监听」页发送一条模拟钉钉消息立即体验分诊与护栏闭环。</div>`;
    }

    return `${bar}${tasks.map(t => {
      const st = STATUS_META[t.status] || { label: t.status, cls: '' };
      const engineLabel = TRIAGE_ENGINE_LABELS[t.triageEngine] || t.triageEngine || '';
      const imgCount = Array.isArray(t.imagePaths) ? t.imagePaths.length : 0;
      const draftVal = Object.prototype.hasOwnProperty.call(ui.draftReplies, t.id)
        ? ui.draftReplies[t.id]
        : (t.replyDraft || '');
      return `
        <div class="card">
          <div class="row">
            <div class="row-wrap">
              <span class="pill pill-primary">${escapeHtml(KIND_LABELS[t.kind] || t.kind)}</span>
              <span class="pill ${st.cls}">${escapeHtml(st.label)}</span>
              ${engineLabel ? `<span class="pill">${escapeHtml(engineLabel)}</span>` : ''}
              ${imgCount > 0 ? `<span class="pill pill-ok">截图 ${imgCount} 张</span>` : ''}
              ${t.simulated ? `<span class="pill">模拟</span>` : ''}
            </div>
            <span class="muted">${fmtTime(t.updatedAt)}</span>
          </div>
          <div style="font-weight:600;">${escapeHtml(t.title)}</div>
          <div class="muted">${t.scope === 'direct' ? '单聊' : '群聊'} · ${escapeHtml(t.senderName)}${t.orcaAgent ? ` · Agent: ${escapeHtml(t.orcaAgent)}` : ''}${t.projectHint ? ` · 项目: ${escapeHtml(t.projectHint)}` : ''}</div>
          <div style="font-size:12px;">${escapeHtml(t.summary)}</div>
          ${t.guardrailDenials && t.guardrailDenials.length > 0 ? `<div class="pill pill-err">已拦截危险调用 ${t.guardrailDenials.length} 次</div>` : ''}
          ${t.executionPlan && t.status === 'awaiting_exec_approval' ? `<div class="log-item">${escapeHtml(t.executionPlan)}</div>` : ''}
          ${t.error ? `<div class="pill pill-err" style="white-space:normal;">${escapeHtml(t.error)}</div>` : ''}
          ${t.status === 'awaiting_reply_approval' ? `
            <label class="field">
              <span>待发回钉钉的回复草稿（可编辑）</span>
              <textarea data-reply-task="${escapeHtml(t.id)}">${escapeHtml(draftVal)}</textarea>
            </label>
          ` : ''}
          ${t.status === 'completed' && t.replyDraft ? `<div class="log-item">已回发：${escapeHtml(t.replyDraft)}</div>` : ''}
          <div class="row-wrap" style="justify-content:flex-end;">
            ${t.orcaWorkspaceId && !t.simulated ? `<button class="btn" data-action="open-ws" data-id="${escapeHtml(t.id)}">打开工作区</button>` : ''}
            ${t.status === 'awaiting_exec_approval' ? `<button class="btn btn-primary" data-action="approve-exec" data-id="${escapeHtml(t.id)}">批准执行</button>` : ''}
            ${t.status === 'awaiting_reply_approval' ? `<button class="btn btn-primary" data-action="approve-reply" data-id="${escapeHtml(t.id)}">确认发回钉钉</button>` : ''}
            ${t.status !== 'completed' && t.status !== 'rejected' ? `<button class="btn btn-danger" data-action="reject-task" data-id="${escapeHtml(t.id)}">忽略</button>` : ''}
          </div>
        </div>
      `;
    }).join('')}`;
  }

  function renderRouting(snap) {
    const routes = ui.routeDraft || snap.config.routes;
    const agents = snap.host.installedAgents || [];
    const projects = snap.host.projects || [];
    const workspaces = snap.host.workspaces || [];
    const aliases = snap.config.projectAliases || [];

    const routeCards = ['data-check', 'ops-action', 'dev-feature', 'bug-fix'].map(kind => {
      const r = routes[kind];
      return `
        <div class="card">
          <div class="row">
            <strong>${escapeHtml(KIND_LABELS[kind])} <span class="muted mono">(${kind})</span></strong>
            <label class="row" style="gap:4px;font-size:12px;">
              <input type="checkbox" data-route-kind="${kind}" data-route-field="enabled" ${r.enabled ? 'checked' : ''} />
              <span>启用</span>
            </label>
          </div>
          <div class="grid-2">
            <label class="field">
              <span>Orca Agent</span>
              <select data-route-kind="${kind}" data-route-field="agent">
                ${(agents.length ? agents : [{ id: 'claude', name: 'claude' }, { id: 'codex', name: 'codex' }]).map(a =>
                  `<option value="${escapeHtml(a.id)}" ${r.agent === a.id ? 'selected' : ''}>${escapeHtml(a.name || a.id)}</option>`
                ).join('')}
              </select>
            </label>
            <label class="field">
              <span>默认安全档位</span>
              <select data-route-kind="${kind}" data-route-field="defaultRisk">
                <option value="L1_AUTO" ${r.defaultRisk === 'L1_AUTO' ? 'selected' : ''}>L1 自动回复</option>
                <option value="L2_CONFIRM_REPLY" ${r.defaultRisk === 'L2_CONFIRM_REPLY' ? 'selected' : ''}>L2 回复前确认</option>
                <option value="L3_CONFIRM_EXEC" ${r.defaultRisk === 'L3_CONFIRM_EXEC' ? 'selected' : ''}>L3 执行前确认</option>
              </select>
            </label>
          </div>
          <div class="grid-2">
            <label class="field">
              <span>默认项目仓库</span>
              <select data-route-kind="${kind}" data-route-field="defaultProjectId">
                <option value="">自动匹配</option>
                ${projects.map(p => `<option value="${escapeHtml(p.id)}" ${r.defaultProjectId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span>默认工作区</span>
              <select data-route-kind="${kind}" data-route-field="workspaceId">
                <option value="">自动选择</option>
                ${workspaces.map(w => `<option value="${escapeHtml(w.id)}" ${r.workspaceId === w.id ? 'selected' : ''}>${escapeHtml(w.name)}</option>`).join('')}
              </select>
            </label>
          </div>
          <label class="field">
            <span>附加执行规范</span>
            <textarea data-route-kind="${kind}" data-route-field="extraPrompt">${escapeHtml(r.extraPrompt || '')}</textarea>
          </label>
        </div>
      `;
    }).join('');

    return `
      ${routeCards}
      <div class="card">
        <strong>项目关键词 → Orca 仓库映射</strong>
        ${aliases.length === 0 ? `<div class="muted">暂无自定义别名，默认按 Orca 项目名自动模糊匹配。</div>` : aliases.map((a, idx) => `
          <div class="row">
            <span class="mono">${escapeHtml(a.keyword)} → ${escapeHtml(a.projectName)}</span>
            <button class="btn" data-action="remove-alias" data-idx="${idx}">删除</button>
          </div>
        `).join('')}
        <div class="grid-2">
          <input type="text" id="alias-keyword" placeholder="关键词，如 订单中心" value="${escapeHtml(ui.aliasDraft.keyword)}" />
          <select id="alias-project">
            <option value="">选择仓库</option>
            ${projects.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')}
          </select>
        </div>
        <button class="btn" data-action="add-alias">添加别名</button>
      </div>
      <button class="btn btn-primary" data-action="save-routes">保存路由配置</button>
    `;
  }

  function renderListener(snap) {
    const s = ui.settingsDraft;
    const directMeta = STREAM_META[snap.listener.direct.state] || STREAM_META.stopped;
    const groupMeta = STREAM_META[snap.listener.group.state] || STREAM_META.stopped;
    const profiles = snap.host.dwsProfiles || [];

    return `
      <div class="card">
        <div class="row">
          <strong>dws 全量长连接状态</strong>
          <button class="btn ${snap.listener.running ? 'btn-danger' : 'btn-primary'}" data-action="toggle-listener">
            ${snap.listener.running ? '停止监听' : '启动监听'}
          </button>
        </div>
        <div class="check-row">
          <span>全量单聊 (all-direct)</span>
          <span class="pill ${directMeta.cls}">${escapeHtml(directMeta.label)}</span>
        </div>
        <div class="check-row">
          <span>全量群聊 (all-group)</span>
          <span class="pill ${groupMeta.cls}">${escapeHtml(groupMeta.label)}</span>
        </div>
        ${snap.listener.direct.lastError ? `<div class="muted" style="color:var(--err);">${escapeHtml(snap.listener.direct.lastError)}</div>` : ''}
        ${snap.listener.group.lastError ? `<div class="muted" style="color:var(--err);">${escapeHtml(snap.listener.group.lastError)}</div>` : ''}
        <hr class="divider" />
        <label class="field">
          <span>DWS Profile</span>
          <input type="text" data-setting="dwsProfile" placeholder="留空使用默认账号" value="${escapeHtml(s.dwsProfile)}" list="dws-profiles" />
          <datalist id="dws-profiles">
            ${profiles.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')}
          </datalist>
        </label>
        <div class="grid-2">
          <label class="check-row"><span>监听单聊</span><input type="checkbox" data-setting="listenDirect" ${s.listenDirect ? 'checked' : ''} /></label>
          <label class="check-row"><span>监听群聊</span><input type="checkbox" data-setting="listenGroup" ${s.listenGroup ? 'checked' : ''} /></label>
        </div>
        <div class="grid-2">
          <label class="field"><span>防抖窗口(秒)</span><input type="number" min="2" max="120" data-setting="debounceSec" value="${escapeHtml(s.debounceSec)}" /></label>
          <label class="check-row" style="margin-top:16px;"><span>启动自动监听</span><input type="checkbox" data-setting="autoStartListener" ${s.autoStartListener ? 'checked' : ''} /></label>
        </div>
        <label class="field"><span>忽略会话 ID（每行一个）</span><textarea data-setting="ignoreConversationsText">${escapeHtml(s.ignoreConversationsText)}</textarea></label>
        <label class="field"><span>忽略发送人（每行一个）</span><textarea data-setting="ignoreSendersText">${escapeHtml(s.ignoreSendersText)}</textarea></label>
        <button class="btn btn-primary" data-action="save-settings">保存监听设置</button>
      </div>

      <div class="card">
        <strong>模拟一条钉钉消息（不发真实群消息）</strong>
        <div class="grid-2">
          <label class="field">
            <span>会话类型</span>
            <select id="sim-scope">
              <option value="group" ${ui.simDraft.scope === 'group' ? 'selected' : ''}>群聊</option>
              <option value="direct" ${ui.simDraft.scope === 'direct' ? 'selected' : ''}>单聊</option>
            </select>
          </label>
          <label class="field">
            <span>发送人</span>
            <input type="text" id="sim-sender" value="${escapeHtml(ui.simDraft.senderName)}" />
          </label>
        </div>
        <label class="field">
          <span>消息内容</span>
          <textarea id="sim-text">${escapeHtml(ui.simDraft.text)}</textarea>
        </label>
        <button class="btn btn-primary" data-action="run-simulate">运行模拟分诊</button>
      </div>

      <div class="card">
        <strong>诊断日志 (${(snap.diagnostics || []).length})</strong>
        <div class="log-list">
          ${(snap.diagnostics || []).length === 0 ? `<div class="muted">暂无日志</div>` : (snap.diagnostics || []).slice(0, 20).map(d => `
            <div class="log-item">
              <div class="row">
                <span class="pill ${d.level === 'error' ? 'pill-err' : d.level === 'warn' ? 'pill-warn' : ''}">${escapeHtml(d.stage)}</span>
                <span class="muted">${fmtTime(d.timestamp)}</span>
              </div>
              <div style="margin-top:4px;word-break:break-word;">${escapeHtml(d.message)}</div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }

  function renderSettings(snap) {
    const s = ui.settingsDraft;
    const mode = s.triageMode || 'orca-agent';
    const agents = snap.host.installedAgents || [];
    const workspaces = snap.host.workspaces || [];
    return `
      <div class="card">
        <strong>分诊引擎设置</strong>
        <label class="field">
          <span>分诊方式</span>
          <select data-setting="triageMode">
            <option value="orca-agent" ${mode === 'orca-agent' ? 'selected' : ''}>Orca 自带 Agent 订阅（推荐，无需 API Key）</option>
            <option value="openai-api" ${mode === 'openai-api' ? 'selected' : ''}>OpenAI 兼容 API Key</option>
            <option value="heuristic" ${mode === 'heuristic' ? 'selected' : ''}>仅本地启发式规则（离线）</option>
          </select>
        </label>
        ${mode === 'orca-agent' ? `
          <div class="muted">复用你已在 Orca 登录的 Agent 订阅，优先续聊热会话，异常时自动降级为规则分诊。</div>
          <div class="grid-2">
            <label class="field">
              <span>分诊 Orca Agent</span>
              <select data-setting="triageOrcaAgent">
                ${(agents.length ? agents : [{ id: 'claude', name: 'Claude Code' }, { id: 'codex', name: 'Codex' }, { id: 'opencode', name: 'OpenCode' }, { id: 'gemini', name: 'Gemini CLI' }]).map(a =>
                  `<option value="${escapeHtml(a.id)}" ${s.triageOrcaAgent === a.id ? 'selected' : ''}>${escapeHtml(a.name || a.id)}</option>`
                ).join('')}
              </select>
            </label>
            <label class="field">
              <span>可选快模型</span>
              <input type="text" data-setting="triageOrcaModel" placeholder="如 claude-haiku-4-5" value="${escapeHtml(s.triageOrcaModel)}" />
            </label>
          </div>
          <label class="field">
            <span>可选分诊工作区（留空自动选本地工作区）</span>
            <select data-setting="triageWorkspaceId">
              <option value="">自动选择本地工作区</option>
              ${workspaces.map(w => `<option value="${escapeHtml(w.id)}" ${s.triageWorkspaceId === w.id ? 'selected' : ''}>${escapeHtml(w.name)}</option>`).join('')}
            </select>
          </label>
        ` : mode === 'openai-api' ? `
          <div class="muted">${snap.hasTriageApiKey ? '已保存 API Key（托管于 Orca secrets:own）' : '未配置 API Key，将自动降级为启发式规则分诊'}</div>
          <label class="field"><span>API Base URL</span><input type="text" data-setting="triageBaseUrl" value="${escapeHtml(s.triageBaseUrl)}" /></label>
          <label class="field"><span>模型名称</span><input type="text" data-setting="triageModel" value="${escapeHtml(s.triageModel)}" /></label>
          <label class="field"><span>API Key（留空保持不变）</span><input type="password" data-setting="apiKey" placeholder="sk-..." value="${escapeHtml(s.apiKey)}" /></label>
        ` : `
          <div class="muted">不调用任何大模型，仅使用内置关键词与多子句规则进行零延迟本地分诊。</div>
        `}
      </div>

      <div class="card">
        <strong>截图与图片附件</strong>
        <label class="check-row">
          <span>自动下载消息截图给 Orca Agent</span>
          <input type="checkbox" data-setting="enableScreenshotDownload" ${s.enableScreenshotDownload ? 'checked' : ''} />
        </label>
        <div class="grid-2">
          <label class="field"><span>单批最多下载张数 (1–12)</span><input type="number" min="1" max="12" data-setting="maxImagesPerBatch" value="${escapeHtml(s.maxImagesPerBatch)}" /></label>
          <div class="muted" style="align-self:end;padding-bottom:6px;">临时目录 24 小时自动清理</div>
        </div>
      </div>

      <div class="card">
        <strong>ME.md 职责与分诊偏好</strong>
        <textarea data-setting="meContext" style="min-height:92px;">${escapeHtml(s.meContext)}</textarea>
      </div>

      <div class="card">
        <strong>安全护栏与自动回复限制</strong>
        <label class="check-row">
          <span>启用 agent.tool.before 硬护栏</span>
          <input type="checkbox" data-setting="enableReadOnlyGuardrail" ${s.enableReadOnlyGuardrail ? 'checked' : ''} />
        </label>
        <div class="grid-2">
          <label class="field"><span>自动回复冷却(秒)</span><input type="number" min="0" data-setting="replyCooldownSec" value="${escapeHtml(s.replyCooldownSec)}" /></label>
          <label class="field"><span>每日自动上限(今日 ${snap.dailyAutoReplyCount})</span><input type="number" min="0" data-setting="dailyAutoReplyLimit" value="${escapeHtml(s.dailyAutoReplyLimit)}" /></label>
        </div>
        <div class="grid-2">
          <label class="field"><span>dws 命令路径</span><input type="text" data-setting="dwsPath" value="${escapeHtml(s.dwsPath)}" /></label>
          <label class="field"><span>orca 命令路径</span><input type="text" data-setting="orcaCliPath" value="${escapeHtml(s.orcaCliPath)}" /></label>
        </div>
        <button class="btn btn-primary" data-action="save-settings">保存设置</button>
      </div>
    `;
  }

  function render() {
    const app = document.getElementById('app');
    if (!app) return;
    const snap = ui.snapshot;

    if (!snap) {
      app.innerHTML = `<div class="content"><div class="empty">${ui.busy ? '正在连接 oneinone 后台 Worker…' : '暂未加载到状态，请点击刷新。'}</div></div>`;
      return;
    }

    let body = '';
    if (ui.tab === 'inbox') body = renderInbox(snap);
    else if (ui.tab === 'routing') body = renderRouting(snap);
    else if (ui.tab === 'listener') body = renderListener(snap);
    else body = renderSettings(snap);

    app.innerHTML = `
      <header class="header">
        <div class="header-row">
          <div class="brand">
            <span class="logo">O</span>
            <div style="min-width:0;">
              <div class="title">oneinone 事务中枢</div>
              <div class="subtitle">${snap.listener.running ? '钉钉监听运行中' : '钉钉监听未启动'} · ${snap.counts.pendingApproval} 待审</div>
            </div>
          </div>
          <div class="header-actions">
            <button class="btn" data-action="refresh">刷新</button>
            <button class="btn ${snap.listener.running ? 'btn-danger' : 'btn-primary'}" data-action="toggle-listener">${snap.listener.running ? '停止' : '启动'}</button>
          </div>
        </div>
        <nav class="tabs">
          <button class="tab ${ui.tab === 'inbox' ? 'active' : ''}" data-action="tab" data-value="inbox">收件箱${snap.counts.pendingApproval ? ` (${snap.counts.pendingApproval})` : ''}</button>
          <button class="tab ${ui.tab === 'routing' ? 'active' : ''}" data-action="tab" data-value="routing">路由</button>
          <button class="tab ${ui.tab === 'listener' ? 'active' : ''}" data-action="tab" data-value="listener">监听</button>
          <button class="tab ${ui.tab === 'settings' ? 'active' : ''}" data-action="tab" data-value="settings">设置</button>
        </nav>
      </header>
      <main class="content">${body}</main>
    `;
  }

  document.addEventListener('input', e => {
    const el = e.target;
    if (el.dataset.replyTask) {
      ui.draftReplies[el.dataset.replyTask] = el.value;
    } else if (el.dataset.setting && ui.settingsDraft) {
      ui.settingsDraft[el.dataset.setting] = el.type === 'checkbox' ? el.checked : (el.type === 'number' ? Number(el.value) : el.value);
    } else if (el.dataset.routeKind && el.dataset.routeField && ui.routeDraft) {
      const k = el.dataset.routeKind;
      ui.routeDraft[k][el.dataset.routeField] = el.type === 'checkbox' ? el.checked : el.value;
    } else if (el.id === 'sim-text') {
      ui.simDraft.text = el.value;
    } else if (el.id === 'sim-sender') {
      ui.simDraft.senderName = el.value;
    } else if (el.id === 'alias-keyword') {
      ui.aliasDraft.keyword = el.value;
    }
  });

  document.addEventListener('change', e => {
    const el = e.target;
    if (el.dataset.setting && ui.settingsDraft) {
      ui.settingsDraft[el.dataset.setting] = el.type === 'checkbox' ? el.checked : (el.type === 'number' ? Number(el.value) : el.value);
      if (el.dataset.setting === 'triageMode') render();
    } else if (el.dataset.routeKind && el.dataset.routeField && ui.routeDraft) {
      const k = el.dataset.routeKind;
      ui.routeDraft[k][el.dataset.routeField] = el.type === 'checkbox' ? el.checked : el.value;
    } else if (el.id === 'sim-scope') {
      ui.simDraft.scope = el.value;
    } else if (el.id === 'alias-project') {
      ui.aliasDraft.projectId = el.value;
    }
  });

  document.addEventListener('click', async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    try {
      if (action === 'tab') {
        ui.tab = btn.dataset.value;
        render();
      } else if (action === 'filter-inbox') {
        ui.inboxFilter = btn.dataset.value;
        render();
      } else if (action === 'refresh') {
        const snap = await callWorker('host.refresh', {});
        if (snap) {
          applySnapshot(snap);
          toast('已刷新 Orca 项目与 dws 账号');
        }
        render();
      } else if (action === 'toggle-listener') {
        const snap = await callWorker('listener.toggle', {});
        if (snap) {
          applySnapshot(snap);
          toast(snap.listener.running ? '已启动钉钉监听' : '已停止钉钉监听');
        }
        render();
      } else if (action === 'approve-exec') {
        const snap = await callWorker('task.approveExec', { taskId: id });
        if (snap) applySnapshot(snap);
        toast('已批准并派发执行');
        render();
      } else if (action === 'approve-reply') {
        const reply = Object.prototype.hasOwnProperty.call(ui.draftReplies, id) ? ui.draftReplies[id] : undefined;
        const snap = await callWorker('task.approveReply', { taskId: id, reply });
        if (snap) applySnapshot(snap);
        toast('已发送回复至钉钉');
        render();
      } else if (action === 'reject-task') {
        const snap = await callWorker('task.reject', { taskId: id });
        if (snap) applySnapshot(snap);
        toast('已忽略该事务');
        render();
      } else if (action === 'open-ws') {
        await callWorker('task.openWorkspace', { taskId: id });
      } else if (action === 'clear-finished') {
        const snap = await callWorker('task.clearFinished', {});
        if (snap) applySnapshot(snap);
        toast('已清理完结任务');
        render();
      } else if (action === 'save-routes') {
        const snap = await callWorker('config.save', { patch: { routes: ui.routeDraft } });
        if (snap) applySnapshot(snap);
        toast('路由配置已保存');
        render();
      } else if (action === 'add-alias') {
        const kw = ui.aliasDraft.keyword.trim();
        const pid = ui.aliasDraft.projectId;
        if (!kw || !pid) {
          toast('请填写关键词并选择仓库');
          return;
        }
        const proj = (ui.snapshot.host.projects || []).find(p => p.id === pid);
        const nextAliases = [...(ui.snapshot.config.projectAliases || []), { keyword: kw, projectId: pid, projectName: proj ? proj.name : pid }];
        const snap = await callWorker('config.save', { patch: { projectAliases: nextAliases } });
        ui.aliasDraft = { keyword: '', projectId: '' };
        if (snap) applySnapshot(snap);
        toast('项目别名已添加');
        render();
      } else if (action === 'remove-alias') {
        const idx = Number(btn.dataset.idx);
        const nextAliases = (ui.snapshot.config.projectAliases || []).filter((_, i) => i !== idx);
        const snap = await callWorker('config.save', { patch: { projectAliases: nextAliases } });
        if (snap) applySnapshot(snap);
        render();
      } else if (action === 'save-settings') {
        const s = ui.settingsDraft;
        const patch = {
          dwsPath: s.dwsPath,
          dwsProfile: s.dwsProfile,
          orcaCliPath: s.orcaCliPath,
          listenDirect: Boolean(s.listenDirect),
          listenGroup: Boolean(s.listenGroup),
          debounceSec: Number(s.debounceSec) || 15,
          autoStartListener: Boolean(s.autoStartListener),
          enableReadOnlyGuardrail: Boolean(s.enableReadOnlyGuardrail),
          triageMode: s.triageMode || 'orca-agent',
          triageOrcaAgent: s.triageOrcaAgent || 'claude',
          triageOrcaModel: s.triageOrcaModel || '',
          triageWorkspaceId: s.triageWorkspaceId || '',
          enableScreenshotDownload: Boolean(s.enableScreenshotDownload),
          maxImagesPerBatch: Number(s.maxImagesPerBatch) || 6,
          triageBaseUrl: s.triageBaseUrl,
          triageModel: s.triageModel,
          meContext: s.meContext,
          ignoreConversations: String(s.ignoreConversationsText || '').split('\n').map(x => x.trim()).filter(Boolean),
          ignoreSenders: String(s.ignoreSendersText || '').split('\n').map(x => x.trim()).filter(Boolean),
          replyCooldownSec: Number(s.replyCooldownSec) || 0,
          dailyAutoReplyLimit: Number(s.dailyAutoReplyLimit) || 0
        };
        const apiKey = s.apiKey && s.apiKey.trim() ? s.apiKey.trim() : undefined;
        const snap = await callWorker('config.save', apiKey ? { patch, apiKey } : { patch });
        ui.settingsDraft.apiKey = '';
        if (snap) applySnapshot(snap);
        toast('设置已保存');
        render();
      } else if (action === 'run-simulate') {
        const snap = await callWorker('simulate.send', ui.simDraft);
        if (snap) {
          applySnapshot(snap);
          ui.tab = 'inbox';
          toast('模拟分诊完成，请查看收件箱');
        }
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
