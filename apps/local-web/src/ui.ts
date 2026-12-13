export function renderLocalConsoleHtml(token: string): string {
  const safeToken = JSON.stringify(token);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agent Public Identity (apid) · 本地控制台</title>
  <style>
    :root {
      --bg: #f6f4ef;
      --surface: #ffffff;
      --ink: #171717;
      --muted: #66635b;
      --border: #e4dfd4;
      --accent: #1d4ed8;
      --accent-soft: #eff6ff;
      --ok-bg: #e7f6ec;
      --ok-ink: #166534;
      --warn-bg: #fef3c7;
      --warn-ink: #92400e;
      --err-bg: #fee2e2;
      --err-ink: #991b1b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      line-height: 1.55;
    }
    header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .topbar {
      max-width: 1120px;
      margin: 0 auto;
      padding: 14px 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 16px; }
    .brand small { font-weight: 500; color: var(--muted); font-size: 12px; }
    nav { display: flex; gap: 6px; flex-wrap: wrap; }
    .tab-btn {
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      padding: 7px 14px;
      border-radius: 9px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .tab-btn.active { background: var(--accent-soft); color: var(--accent); border-color: #bfdbfe; }
    .tab-btn:hover { color: var(--ink); }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 64px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px;
      margin-bottom: 16px;
    }
    .card h2 { margin: 0 0 12px; font-size: 17px; }
    .card h3 { margin: 0 0 8px; font-size: 15px; }
    .stat-num { font-size: 24px; font-weight: 700; }
    .stat-label { font-size: 12px; color: var(--muted); }
    .badge { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .b-ok { background: var(--ok-bg); color: var(--ok-ink); }
    .b-warn { background: var(--warn-bg); color: var(--warn-ink); }
    .b-err { background: var(--err-bg); color: var(--err-ink); }
    .b-neutral { background: #efece5; color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    button.btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      padding: 7px 13px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    button.btn:hover { border-color: var(--accent); color: var(--accent); }
    button.btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    button.btn-primary:hover { background: #1e40af; color: #fff; }
    button.btn-danger { background: var(--err-bg); color: var(--err-ink); border-color: #fecaca; }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin: 10px 0 4px; }
    input, textarea, select {
      width: 100%;
      padding: 8px 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font: inherit;
      font-size: 13px;
      background: #fff;
    }
    textarea { min-height: 76px; resize: vertical; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-size: 12px; color: var(--muted); font-weight: 600; }
    .panel { display: none; }
    .panel.active { display: block; }
    .toast {
      position: fixed;
      right: 20px;
      bottom: 20px;
      background: #171717;
      color: #fff;
      padding: 10px 16px;
      border-radius: 10px;
      font-size: 13px;
      opacity: 0;
      transition: opacity 0.2s;
      pointer-events: none;
    }
    .toast.show { opacity: 1; }
    .approval-banner {
      border: 1px solid #fcd34d;
      background: #fffbeb;
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 16px;
    }
    pre {
      margin: 6px 0 0;
      padding: 10px;
      background: #f1eee7;
      border-radius: 8px;
      font-size: 12px;
      overflow-x: auto;
      max-height: 220px;
    }
  </style>
</head>
<body>
  <header>
    <div class="topbar">
      <div class="brand">
        <span>Agent Public Identity</span>
        <small>apid v0.2 · 仅限本机 127.0.0.1</small>
      </div>
      <nav>
        <button class="tab-btn active" data-tab="identity">1. 身份与名片</button>
        <button class="tab-btn" data-tab="services">2. 服务与知识包</button>
        <button class="tab-btn" data-tab="tasks">3. 任务审批与审计 <span id="pending-pill"></span></button>
        <button class="tab-btn" data-tab="network">4. 网络与联邦</button>
      </nav>
    </div>
  </header>

  <main class="wrap">
    <section id="tab-identity" class="panel active"></section>
    <section id="tab-services" class="panel"></section>
    <section id="tab-tasks" class="panel"></section>
    <section id="tab-network" class="panel"></section>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    const TOKEN = ${safeToken};
    let state = null;
    let activeTab = "identity";

    function esc(v) {
      return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      setTimeout(() => el.classList.remove("show"), 2600);
    }

    async function api(path, method = "GET", body) {
      const res = await fetch(path, {
        method,
        headers: {
          "X-Apid-Token": TOKEN,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data?.error?.message || data?.error || ("HTTP " + res.status);
        throw new Error(msg);
      }
      return data;
    }

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + activeTab));
      });
    });

    async function refresh() {
      try {
        state = await api("/api/overview");
        renderAll();
      } catch (err) {
        showToast("加载失败：" + err.message);
      }
    }

    function renderAll() {
      const pendingCount = state?.costSummary?.pendingApprovalCount || 0;
      document.getElementById("pending-pill").innerHTML =
        pendingCount > 0 ? '<span class="badge b-warn">' + pendingCount + "</span>" : "";
      renderIdentityTab();
      renderServicesTab();
      renderTasksTab();
      renderNetworkTab();
    }

    function renderIdentityTab() {
      const id = state.identity || {};
      const cs = state.costSummary || {};
      const paused = id.status === "paused";
      const runtimesHtml = (state.runtimes || [])
        .map(
          (r) => \`<tr>
            <td><strong>\${esc(r.bindingId)}</strong> (\${esc(r.runtimeType)})</td>
            <td><span class="badge b-neutral">\${esc(r.maxIsolationTier)}</span></td>
            <td><span class="badge \${r.healthStatus === "healthy" ? "b-ok" : "b-warn"}">\${esc(r.healthStatus)}</span></td>
            <td class="mono">\${esc(r.version || "-")}</td>
          </tr>\`,
        )
        .join("");

      document.getElementById("tab-identity").innerHTML = \`
        <div class="stats">
          <div class="card"><div class="stat-num">\${paused ? "已总停机" : "正常接单"}</div><div class="stat-label">节点接单总开关</div></div>
          <div class="card"><div class="stat-num">\${(state.services || []).length}</div><div class="stat-label">已配置服务</div></div>
          <div class="card"><div class="stat-num">\${cs.todayTasks || 0}</div><div class="stat-label">今日任务数</div></div>
          <div class="card"><div class="stat-num">\${cs.todayCostMinor || 0} ¢</div><div class="stat-label">今日估算模型成本 (USD_CENT)</div></div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="row">
              <h2>加密公开身份</h2>
              <span class="badge \${paused ? "b-warn" : "b-ok"}">\${esc(id.status || "ready")}</span>
            </div>
            <label>唯一身份标识 (AID)</label>
            <div class="mono">\${esc(id.aid)}</div>
            <label>公钥指纹 (SHA-256)</label>
            <div class="mono">\${esc(id.fingerprint)}</div>
            <label>密钥来源</label>
            <div>\${esc(id.keySource)}</div>
            <div class="actions">
              <button class="btn \${paused ? "btn-primary" : "btn-danger"}" onclick="togglePauseAll(\${paused})">\${paused ? "恢复全部接单" : "一键总停机 (Pause All)"}</button>
              <button class="btn" onclick="window.open('/public-card?token=' + encodeURIComponent(TOKEN), '_blank')">预览公开名片页</button>
              <button class="btn" onclick="exportCard()">导出离线名片文件</button>
            </div>
          </div>

          <div class="card">
            <h2>编辑公开简历</h2>
            <label>显示名称</label>
            <input id="f-name" value="\${esc(id.displayName || "")}" />
            <label>一句话定位 (Headline)</label>
            <input id="f-headline" value="\${esc(id.headline || "")}" />
            <label>简介 (Bio)</label>
            <textarea id="f-bio">\${esc(id.bio || "")}</textarea>
            <label>专业领域（逗号分隔）</label>
            <input id="f-domains" value="\${esc((id.domains || []).join(", "))}" />
            <label>支持语言（逗号分隔）</label>
            <input id="f-langs" value="\${esc((id.languages || []).join(", "))}" />
            <div class="actions">
              <button class="btn btn-primary" onclick="saveProfile()">保存公开简历</button>
            </div>
          </div>
        </div>

        <div class="card">
          <h2>已接入的隔离 Runtime（零侵入日常配置）</h2>
          <table>
            <thead><tr><th>绑定 ID</th><th>最高隔离等级</th><th>健康度</th><th>实测版本</th></tr></thead>
            <tbody>\${runtimesHtml || '<tr><td colspan="4">暂无已接入 Runtime，请运行 apid runtime add</td></tr>'}</tbody>
          </table>
        </div>
      \`;
    }

    function renderServicesTab() {
      const packs = state.knowledgePacks || [];
      const servicesHtml = (state.services || [])
        .map((s) => {
          const m = s.manifest;
          const p = s.localPolicy;
          const ds = s.dailyStats || { taskCount: 0, totalModelCostMinor: 0 };
          return \`<div class="card">
            <div class="row">
              <div>
                <h3>\${esc(m.name)} <span class="mono">(\${esc(s.serviceId)}@v\${s.activeVersion})</span></h3>
                <div style="color:var(--muted);font-size:13px;">\${esc(m.summary)}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <span class="badge b-neutral">\${esc(m.requiredIsolationTier)}</span>
                <span class="badge b-neutral">\${esc(m.visibility)}</span>
                <span class="badge \${s.acceptingTasks ? "b-ok" : "b-warn"}">\${esc(s.lifecycleState)}\${s.acceptingTasks ? " · 接单中" : " · 未接单"}</span>
              </div>
            </div>
            <div class="grid-2" style="margin-top:12px;">
              <div>
                <label>接单审批模式</label>
                <select id="mode-\${esc(s.serviceId)}">
                  <option value="manual_only" \${p.acceptMode === "manual_only" ? "selected" : ""}>人工审批接单 (manual_only)</option>
                  <option value="auto_trusted" \${p.acceptMode === "auto_trusted" ? "selected" : ""}>仅可信白名单自动 (auto_trusted)</option>
                  <option value="auto_trusted_and_federated" \${p.acceptMode === "auto_trusted_and_federated" ? "selected" : ""}>可信与联邦自动 (auto_trusted_and_federated)</option>
                  <option value="auto_all" \${p.acceptMode === "auto_all" ? "selected" : ""}>公开自动 (auto_all)</option>
                </select>
                <label>关联受控知识包（逗号分隔名称）</label>
                <input id="kp-\${esc(s.serviceId)}" value="\${esc((p.knowledgePackRefs || []).join(", "))}" placeholder="例如 python-rubric" />
              </div>
              <div>
                <label>今日调用 / 日任务上限（当前 \${ds.taskCount} / \${p.dailyTaskCap}）</label>
                <input type="number" id="cap-\${esc(s.serviceId)}" value="\${p.dailyTaskCap}" />
                <label>今日模型花费 / 日预算上限 USD_CENT（当前 \${ds.totalModelCostMinor} / \${p.dailyModelBudgetMinor}）</label>
                <input type="number" id="budget-\${esc(s.serviceId)}" value="\${p.dailyModelBudgetMinor}" />
              </div>
            </div>
            <div class="actions">
              <button class="btn btn-primary" onclick="updatePolicy('\${esc(s.serviceId)}')">保存策略</button>
              <button class="btn" onclick="svcAction('\${esc(s.serviceId)}', 'publish')">发布 / 重新签发</button>
              <button class="btn" onclick="svcAction('\${esc(s.serviceId)}', '\${s.acceptingTasks ? "pause" : "resume"}')">\${s.acceptingTasks ? "暂停接单" : "恢复接单"}</button>
              <button class="btn btn-danger" onclick="svcAction('\${esc(s.serviceId)}', 'retire')">下架服务</button>
            </div>
          </div>\`;
        })
        .join("");

      const packsHtml = packs
        .map(
          (k) => \`<tr>
            <td class="mono">\${esc(k.name)}</td>
            <td>\${k.bytes} B</td>
            <td>\${esc(k.preview)}</td>
            <td><button class="btn btn-danger" onclick="deleteKnowledge('\${esc(k.name)}')">删除</button></td>
          </tr>\`,
        )
        .join("");

      document.getElementById("tab-services").innerHTML = \`
        \${servicesHtml || '<div class="card">暂无服务，请使用 CLI 运行 apid service create</div>'}
        <div class="card">
          <h2>受控知识包管理 (Knowledge Packs · 单包上限 8KB)</h2>
          <p style="font-size:13px;color:var(--muted);margin-top:0;">只允许放入可对外服务引用的规范要点，严禁放入绝密资料或私钥。</p>
          <div class="grid-2">
            <div>
              <label>知识包名称</label>
              <input id="kp-new-name" placeholder="python-review-rubric" />
              <label>只读知识内容</label>
              <textarea id="kp-new-content" placeholder="例如：优先检查命令注入、SQL 拼接和裸 except..."></textarea>
              <div class="actions"><button class="btn btn-primary" onclick="saveKnowledge()">保存知识包</button></div>
            </div>
            <div>
              <table>
                <thead><tr><th>名称</th><th>大小</th><th>摘要</th><th>操作</th></tr></thead>
                <tbody>\${packsHtml || '<tr><td colspan="4">暂无知识包</td></tr>'}</tbody>
              </table>
            </div>
          </div>
        </div>
      \`;
    }

    function renderTasksTab() {
      const tasks = state.tasks || [];
      const pending = tasks.filter((t) => t.state === "pending_approval");
      const pendingHtml = pending
        .map(
          (t) => \`<div class="approval-banner">
            <div class="row">
              <div>
                <strong>待人工审批：\${esc(t.serviceId)}@v\${t.serviceVersion}</strong>
                <div class="mono">taskId: \${esc(t.taskId)} · caller: \${esc(t.peerAid)}</div>
                <div class="mono">inputDigest: \${esc(t.inputDigest)}</div>
              </div>
              <div class="actions">
                <button class="btn btn-primary" onclick="approveTask('\${esc(t.taskId)}')">批准并隔离执行</button>
                <button class="btn btn-danger" onclick="rejectTask('\${esc(t.taskId)}')">拒绝任务</button>
              </div>
            </div>
          </div>\`,
        )
        .join("");

      const rowsHtml = tasks
        .map(
          (t) => \`<tr>
            <td class="mono">\${esc(t.taskId)}</td>
            <td>\${esc(t.serviceId)}@v\${t.serviceVersion}</td>
            <td><span class="badge \${t.state === "delivered" ? "b-ok" : t.state === "pending_approval" ? "b-warn" : "b-err"}">\${esc(t.state)}</span></td>
            <td>\${t.latencyMs ?? "-"} ms / \${t.estimatedModelCostMinor}¢</td>
            <td class="mono">\${t.receipt ? esc(t.receipt.receiptId) : esc(t.errorCode || "-")}</td>
          </tr>\`,
        )
        .join("");

      const auditsHtml = (state.audits || [])
        .slice(0, 20)
        .map(
          (a) => \`<tr>
            <td class="mono">\${esc(a.createdAt.slice(11, 19))}</td>
            <td>\${esc(a.actor)}</td>
            <td>\${esc(a.entityType)}:\${esc(a.entityId)}</td>
            <td>\${esc(a.prevState || "-")} → <strong>\${esc(a.nextState)}</strong></td>
            <td class="mono">\${esc(a.reason || "")}</td>
          </tr>\`,
        )
        .join("");

      document.getElementById("tab-tasks").innerHTML = \`
        \${pendingHtml}
        <div class="card">
          <div class="row"><h2>任务流水与签名回执</h2><button class="btn" onclick="refresh()">刷新</button></div>
          <table>
            <thead><tr><th>Task ID</th><th>服务</th><th>状态</th><th>耗时 / 成本</th><th>回执 / 错误码</th></tr></thead>
            <tbody>\${rowsHtml || '<tr><td colspan="5">暂无任务记录</td></tr>'}</tbody>
          </table>
        </div>
        <div class="card">
          <h2>状态审计事件流（最近 20 条）</h2>
          <table>
            <thead><tr><th>时间</th><th>操作者</th><th>对象</th><th>状态变更</th><th>原因</th></tr></thead>
            <tbody>\${auditsHtml || '<tr><td colspan="5">暂无审计记录</td></tr>'}</tbody>
          </table>
        </div>
      \`;
    }

    function renderNetworkTab() {
      const ts = state.tailscale || {};
      const peers = state.federationPeers || [];
      const peersHtml = peers
        .map(
          (p) => \`<tr>
            <td class="mono">\${esc(p.hubAid)}</td>
            <td class="mono">\${esc(p.url)}</td>
            <td><span class="badge \${p.mode === "delivery" ? "b-ok" : "b-warn"}">\${esc(p.mode)}</span></td>
            <td>\${esc(p.transport)}</td>
            <td>\${p.mode === "discovery" ? '<button class="btn btn-primary" onclick="allowDelivery(\\'' + esc(p.hubAid) + '\\')">升级为允许转发</button>' : "已开启转发"}</td>
          </tr>\`,
        )
        .join("");

      document.getElementById("tab-network").innerHTML = \`
        <div class="grid-2">
          <div class="card">
            <h2>Tailscale 与私有 Hub 状态</h2>
            <p>Tailscale 安装：<strong>\${ts.installed ? "已安装" : "未安装"}</strong> · 运行状态：<strong>\${ts.running ? "运行中" : "未运行"}</strong></p>
            <p>Tailnet HTTPS 建议地址：<span class="mono">\${esc(ts.suggestedHubHttpsUrl || "需先启动 Tailscale")}</span></p>
            <p>本地转发命令：<code class="mono">tailscale serve --bg 18410</code></p>
          </div>
          <div class="card">
            <h2>添加联邦伙伴（双私有 Hub）</h2>
            <label>对端 Hub AID</label>
            <input id="fed-aid" placeholder="aid_..." />
            <label>对端 HTTPS 地址（Tailscale / LAN）</label>
            <input id="fed-url" placeholder="https://mac-b.tailnet.ts.net" />
            <label>备注名称</label>
            <input id="fed-label" placeholder="mac-b" />
            <div class="actions"><button class="btn btn-primary" onclick="addFederationPeer()">添加伙伴（先仅允许 discovery）</button></div>
          </div>
        </div>
        <div class="card">
          <h2>已配置的联邦伙伴列表</h2>
          <table>
            <thead><tr><th>Hub AID</th><th>URL</th><th>放行模式</th><th>通道</th><th>操作</th></tr></thead>
            <tbody>\${peersHtml || '<tr><td colspan="5">暂未配置联邦伙伴</td></tr>'}</tbody>
          </table>
        </div>
      \`;
    }

    async function togglePauseAll(currentlyPaused) {
      try {
        await api(currentlyPaused ? "/api/identity/resume" : "/api/identity/pause", "POST");
        showToast(currentlyPaused ? "已恢复全部接单" : "已触发一键总停机");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function saveProfile() {
      try {
        await api("/api/identity/update", "POST", {
          displayName: document.getElementById("f-name").value,
          headline: document.getElementById("f-headline").value,
          bio: document.getElementById("f-bio").value,
          domains: document.getElementById("f-domains").value.split(",").map((s) => s.trim()).filter(Boolean),
          languages: document.getElementById("f-langs").value.split(",").map((s) => s.trim()).filter(Boolean),
        });
        showToast("公开简历已更新");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function exportCard() {
      try {
        const res = await api("/api/profile/export", "POST");
        showToast("已导出至：" + res.htmlPath);
      } catch (e) { showToast(e.message); }
    }

    async function svcAction(serviceId, action) {
      try {
        await api("/api/service/action", "POST", { serviceId, action });
        showToast("服务操作成功：" + action);
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function updatePolicy(serviceId) {
      try {
        await api("/api/service/action", "POST", {
          serviceId,
          action: "update_policy",
          acceptMode: document.getElementById("mode-" + serviceId).value,
          dailyTaskCap: Number(document.getElementById("cap-" + serviceId).value),
          dailyModelBudgetMinor: Number(document.getElementById("budget-" + serviceId).value),
          knowledgePackRefs: document.getElementById("kp-" + serviceId).value.split(",").map((s) => s.trim()).filter(Boolean),
        });
        showToast("服务策略已保存");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function approveTask(taskId) {
      try {
        showToast("已批准，正在启动隔离 Runtime 执行...");
        await api("/api/task/approve", "POST", { taskId });
        showToast("任务执行完成并生成签名回执");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function rejectTask(taskId) {
      try {
        await api("/api/task/reject", "POST", { taskId, reason: "rejected_in_local_web" });
        showToast("已拒绝任务并销毁临时载荷");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function saveKnowledge() {
      try {
        await api("/api/knowledge/save", "POST", {
          name: document.getElementById("kp-new-name").value,
          content: document.getElementById("kp-new-content").value,
        });
        showToast("受控知识包已保存");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function deleteKnowledge(name) {
      try {
        await api("/api/knowledge/delete", "POST", { name });
        showToast("已删除知识包：" + name);
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function addFederationPeer() {
      try {
        await api("/api/federation/add", "POST", {
          hubAid: document.getElementById("fed-aid").value,
          url: document.getElementById("fed-url").value,
          label: document.getElementById("fed-label").value,
          mode: "discovery",
        });
        showToast("联邦伙伴已添加（discovery 模式）");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function allowDelivery(hubAid) {
      try {
        await api("/api/federation/allow-delivery", "POST", { hubAid });
        showToast("已升级为允许跨机转发 (delivery)");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    refresh();
  </script>
</body>
</html>`;
}
