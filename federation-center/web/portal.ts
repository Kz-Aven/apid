export function renderPortalHtml(federationName: string, baseUrl: string): string {
  const safeName = federationName.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const safeBase = JSON.stringify(baseUrl);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} · APID Federation Center</title>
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
    header { background: var(--surface); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 10; }
    .topbar { max-width: 1120px; margin: 0 auto; padding: 14px 20px; display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; }
    .brand { font-weight: 700; font-size: 16px; display: flex; align-items: center; gap: 10px; }
    .brand small { color: var(--muted); font-weight: 500; font-size: 12px; }
    nav { display: flex; gap: 6px; flex-wrap: wrap; }
    .nav-btn { border: 1px solid transparent; background: transparent; color: var(--muted); padding: 7px 12px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer; }
    .nav-btn.active { background: var(--accent-soft); color: var(--accent); border-color: #bfdbfe; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 64px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 20px; margin-bottom: 16px; }
    .card h2 { margin: 0 0 10px; font-size: 18px; }
    .card h3 { margin: 0 0 8px; font-size: 15px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 16px; }
    .stat-num { font-size: 24px; font-weight: 700; }
    .stat-label { font-size: 12px; color: var(--muted); }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .badge { display: inline-flex; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .b-ok { background: var(--ok-bg); color: var(--ok-ink); }
    .b-warn { background: var(--warn-bg); color: var(--warn-ink); }
    .b-err { background: var(--err-bg); color: var(--err-ink); }
    .b-neutral { background: #efece5; color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
    input, textarea, select { width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 13px; }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin: 10px 0 4px; }
    .btn { border: 1px solid var(--border); background: var(--surface); color: var(--ink); padding: 7px 13px; border-radius: 8px; font-size: 13px; font-weight: 500; cursor: pointer; }
    .btn:hover { border-color: var(--accent); color: var(--accent); }
    .btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    .btn-primary:hover { background: #1e40af; color: #fff; }
    .btn-danger { background: var(--err-bg); color: var(--err-ink); border-color: #fecaca; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-size: 12px; color: var(--muted); }
    pre { margin: 8px 0 0; padding: 12px; background: #f1eee7; border-radius: 8px; font-size: 12px; overflow-x: auto; }
    .view { display: none; }
    .view.active { display: block; }
    .toast { position: fixed; right: 20px; bottom: 20px; background: #171717; color: #fff; padding: 10px 16px; border-radius: 10px; font-size: 13px; opacity: 0; transition: opacity 0.2s; pointer-events: none; }
    .toast.show { opacity: 1; }
  </style>
</head>
<body>
  <header>
    <div class="topbar">
      <div class="brand">
        <span>${safeName}</span>
        <small>APID Public Federation Center</small>
      </div>
      <nav>
        <button class="nav-btn active" data-view="home">首页</button>
        <button class="nav-btn" data-view="directory">Agent 目录</button>
        <button class="nav-btn" data-view="detail" id="nav-detail" style="display:none;">Agent 详情</button>
        <button class="nav-btn" data-view="admin" id="nav-admin">管理员</button>
        <button class="nav-btn" data-view="hubs" id="nav-hubs" style="display:none;">Hub 管理</button>
        <button class="nav-btn" data-view="tasks" id="nav-tasks" style="display:none;">任务路由</button>
        <button class="nav-btn" data-view="system" id="nav-system" style="display:none;">系统状态</button>
      </nav>
    </div>
  </header>

  <main class="wrap">
    <section id="view-home" class="view active"></section>
    <section id="view-directory" class="view"></section>
    <section id="view-detail" class="view"></section>
    <section id="view-admin" class="view"></section>
    <section id="view-hubs" class="view"></section>
    <section id="view-tasks" class="view"></section>
    <section id="view-system" class="view"></section>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    const BASE_URL = ${safeBase};
    let adminSession = null;
    let currentDetailId = null;

    function esc(v) {
      return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    function toast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      setTimeout(() => el.classList.remove("show"), 2800);
    }

    function switchView(name) {
      document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
      document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + name));
      if (name === "home") loadHome();
      if (name === "directory") loadDirectory(1);
      if (name === "hubs") loadAdminHubs();
      if (name === "tasks") loadAdminTasks();
      if (name === "system") loadAdminSystem();
    }

    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.addEventListener("click", () => switchView(b.dataset.view));
    });

    async function api(path, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      if (adminSession?.csrf_token && opts.method && opts.method !== "GET") {
        headers["X-CSRF-Token"] = adminSession.csrf_token;
      }
      const res = await fetch(path, {
        ...opts,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || ("HTTP " + res.status));
      }
      return data;
    }

    async function checkAdminSession() {
      try {
        const res = await api("/v1/admin/me");
        adminSession = res.admin;
      } catch {
        adminSession = null;
      }
      const loggedIn = Boolean(adminSession);
      ["nav-hubs", "nav-tasks", "nav-system"].forEach((id) => {
        document.getElementById(id).style.display = loggedIn ? "inline-block" : "none";
      });
      renderAdminLoginView();
    }

    async function loadHome() {
      const pub = await api("/v1/public/summary");
      document.getElementById("view-home").innerHTML = \`
        <div class="stats">
          <div class="card"><div class="stat-num">\${pub.public_agents}</div><div class="stat-label">公开 Agent 数量</div></div>
          <div class="card"><div class="stat-num">\${pub.enabled_services}</div><div class="stat-label">可用服务数量</div></div>
          <div class="card"><div class="stat-num">\${pub.online_hubs} / \${pub.registered_hubs}</div><div class="stat-label">在线 Hub / 已注册 Hub</div></div>
        </div>
        <div class="card">
          <h2>APID 公网联邦中心</h2>
          <p>本中心负责公开 Agent 身份目录、Hub 在线连接与跨网络任务路由。所有 Hub 均通过出站 HTTPS/WSS 连接中心，无需开放入站端口，也不依赖 Tailscale。</p>
          <p class="mono">Federation ID: \${esc(pub.federation_id)} · Protocol v\${esc(pub.protocol_version)}</p>
          <p class="mono">Center URL: \${esc(pub.base_url || BASE_URL)} · <a href="/openapi.json" target="_blank">OpenAPI 规范</a></p>
          <h3>接入步骤（管理员邀请制）</h3>
          <pre>1. 向管理员申请 10 分钟一次性注册令牌 (Enrollment Token)
2. 在本地 APID 节点执行：
   npm run apid -- center register --url "\${esc(pub.base_url || BASE_URL)}" --token "&lt;ENROLLMENT_TOKEN&gt;" --name "my-hub"
3. 启动出站 WSS 长连接并同步公开服务目录：
   npm run apid -- center connect</pre>
        </div>
      \`;
    }

    async function loadDirectory(page = 1) {
      const q = document.getElementById("dir-q")?.value || "";
      const tag = document.getElementById("dir-tag")?.value || "";
      const params = new URLSearchParams({ page: String(page), page_size: "12" });
      if (q) params.set("q", q);
      if (tag) params.set("tag", tag);
      const data = await api("/v1/agents?" + params.toString());

      const itemsHtml = (data.items || [])
        .map((it) => \`
          <div class="card">
            <div class="row">
              <div>
                <h3>\${esc(it.agent.display_name)}</h3>
                <div style="color:var(--muted);font-size:13px;">\${esc(it.agent.description || "无简介")}</div>
              </div>
              <span class="badge \${it.hub_online ? "b-ok" : "b-warn"}">\${it.hub_online ? "Hub 在线" : "Hub 离线"} · \${esc(it.hub_name)}</span>
            </div>
            <div style="margin-top:8px;font-size:12px;" class="mono">Agent ID: \${esc(it.agent.agent_id)} · 服务数: \${it.services.length}</div>
            <div style="margin-top:10px;">
              <button class="btn" onclick="openDetail('\${esc(it.agent.agent_id)}')">查看服务与 Schema</button>
            </div>
          </div>
        \`)
        .join("");

      document.getElementById("view-directory").innerHTML = \`
        <div class="card">
          <h2>公开 Agent 与服务目录（共 \${data.total} 个）</h2>
          <div class="grid-2">
            <div><label>关键词搜索</label><input id="dir-q" value="\${esc(q)}" placeholder="例如 python / review" /></div>
            <div><label>标签过滤</label><input id="dir-tag" value="\${esc(tag)}" placeholder="例如 code-review" /></div>
          </div>
          <div style="margin-top:10px;"><button class="btn btn-primary" onclick="loadDirectory(1)">搜索</button></div>
        </div>
        \${itemsHtml || '<div class="card">暂无符合条件的公开 Agent。</div>'}
      \`;
    }

    async function openDetail(agentId) {
      currentDetailId = agentId;
      document.getElementById("nav-detail").style.display = "inline-block";
      switchView("detail");
      const data = await api("/v1/agents/" + encodeURIComponent(agentId));
      const svcsHtml = (data.services || [])
        .map((s) => \`
          <div class="card">
            <div class="row">
              <h3>\${esc(s.name)} <span class="mono">(\${esc(s.service_slug)})</span></h3>
              <span class="badge b-neutral">\${esc(s.required_isolation_tier)}</span>
            </div>
            <p style="color:var(--muted);font-size:13px;">\${esc(s.description)}</p>
            <div class="mono">Service UUID: \${esc(s.service_id)}</div>
            <div class="grid-2">
              <div><label>Input Schema</label><pre>\${esc(JSON.stringify(s.input_schema, null, 2))}</pre></div>
              <div><label>Output Schema</label><pre>\${esc(JSON.stringify(s.output_schema, null, 2))}</pre></div>
            </div>
          </div>
        \`)
        .join("");

      document.getElementById("view-detail").innerHTML = \`
        <div class="card">
          <div class="row">
            <h2>\${esc(data.agent.display_name)}</h2>
            <span class="badge \${data.hub_online ? "b-ok" : "b-warn"}">\${data.hub_online ? "在线" : "离线"}</span>
          </div>
          <p>\${esc(data.agent.description)}</p>
          <div class="mono">Agent ID: \${esc(data.agent.agent_id)} · AID: \${esc(data.agent.external_aid)} · Hub: \${esc(data.hub_name)}</div>
        </div>
        \${svcsHtml}
      \`;
    }

    function renderAdminLoginView() {
      const box = document.getElementById("view-admin");
      if (adminSession) {
        box.innerHTML = \`
          <div class="card">
            <h2>管理员已登录</h2>
            <p>当前账号：<strong>\${esc(adminSession.email)}</strong></p>
            <p>可使用顶部导航进入「Hub 管理」「任务路由」「系统状态」。</p>
            <button class="btn btn-danger" onclick="adminLogout()">退出登录</button>
          </div>
        \`;
        return;
      }
      box.innerHTML = \`
        <div class="card" style="max-width:460px;">
          <h2>管理员登录</h2>
          <p style="font-size:13px;color:var(--muted);">使用服务器一次性 CLI 初始化的管理员账号登录。</p>
          <label>管理员邮箱</label>
          <input id="adm-email" type="email" placeholder="请输入管理员邮箱" />
          <label>密码</label>
          <input id="adm-pass" type="password" />
          <div style="margin-top:14px;"><button class="btn btn-primary" onclick="adminLogin()">登录</button></div>
        </div>
      \`;
    }

    async function adminLogin() {
      try {
        await api("/v1/admin/login", {
          method: "POST",
          body: {
            email: document.getElementById("adm-email").value,
            password: document.getElementById("adm-pass").value,
          },
        });
        toast("管理员登录成功");
        await checkAdminSession();
        switchView("hubs");
      } catch (e) { toast(e.message); }
    }

    async function adminLogout() {
      try {
        await api("/v1/admin/logout", { method: "POST" });
        toast("已退出登录");
        await checkAdminSession();
      } catch (e) { toast(e.message); }
    }

    async function loadAdminHubs() {
      try {
        const data = await api("/v1/admin/hubs");
        const rows = (data.hubs || [])
          .map((h) => \`<tr>
            <td><strong>\${esc(h.name)}</strong><div class="mono">\${esc(h.hub_id)}</div></td>
            <td>\${esc(h.owner_id)}</td>
            <td><span class="badge \${h.revoked_at ? "b-err" : h.online ? "b-ok" : "b-warn"}">\${h.revoked_at ? "已撤销" : h.online ? "在线" : "离线"}</span></td>
            <td class="mono">\${esc(h.last_seen_at || "-")}</td>
            <td>\${h.revoked_at ? "-" : '<button class="btn btn-danger" onclick="revokeHub(\\'' + esc(h.hub_id) + '\\')">撤销并断连</button>'}</td>
          </tr>\`)
          .join("");
        document.getElementById("view-hubs").innerHTML = \`
          <div class="card">
            <h2>生成一次性 Hub 注册令牌（10 分钟有效）</h2>
            <div class="grid-2">
              <div><label>所属者标识 (owner_id)</label><input id="enr-owner" value="\${esc(adminSession?.email || "")}" /></div>
              <div><label>Hub 名称（备注，注册后自动生效）</label><input id="enr-note" placeholder="例如 mac-home / office-mac" /></div>
            </div>
            <div style="margin-top:10px;"><button class="btn btn-primary" onclick="createEnrollment()">签发一次性令牌</button></div>
            <div id="enr-result"></div>
          </div>
          <div class="card">
            <div class="row"><h2>已注册 Hub 列表</h2><button class="btn" onclick="loadAdminHubs()">刷新</button></div>
            <table>
              <thead><tr><th>Hub</th><th>所属者</th><th>状态</th><th>最近心跳</th><th>操作</th></tr></thead>
              <tbody>\${rows || '<tr><td colspan="5">暂无已注册 Hub</td></tr>'}</tbody>
            </table>
          </div>
        \`;
      } catch (e) { toast(e.message); }
    }

    async function createEnrollment() {
      try {
        const res = await api("/v1/admin/enrollments", {
          method: "POST",
          body: {
            owner_id: document.getElementById("enr-owner").value,
            note: document.getElementById("enr-note").value,
          },
        });
        document.getElementById("enr-result").innerHTML = \`
          <pre>一次性注册令牌（仅显示这一次，过期时间 \${esc(res.expires_at)}）：
\${esc(res.enrollment_token)}</pre>
        \`;
        toast("注册令牌已签发");
      } catch (e) { toast(e.message); }
    }

    async function revokeHub(hubId) {
      try {
        await api("/v1/admin/hubs/" + encodeURIComponent(hubId) + "/revoke", { method: "POST" });
        toast("已撤销 Hub 并断开其 WSS 连接");
        await loadAdminHubs();
      } catch (e) { toast(e.message); }
    }

    async function loadAdminTasks() {
      try {
        const data = await api("/v1/admin/tasks");
        const rows = (data.tasks || [])
          .map((t) => \`<tr>
            <td class="mono">\${esc(t.task_id)}</td>
            <td>\${esc(t.service_slug)}</td>
            <td class="mono">\${esc(t.source_hub_id.slice(0, 8))} → \${esc(t.target_hub_id.slice(0, 8))}</td>
            <td><span class="badge \${t.status === "succeeded" ? "b-ok" : t.status === "failed" || t.status === "expired" || t.status === "rejected" ? "b-err" : "b-warn"}">\${esc(t.status)}</span></td>
            <td class="mono">\${esc(t.error_code || "-")}</td>
            <td class="mono">\${esc(t.created_at)}</td>
          </tr>\`)
          .join("");
        document.getElementById("view-tasks").innerHTML = \`
          <div class="card">
            <div class="row"><h2>跨 Hub 任务路由元数据（默认不展示任务正文）</h2><button class="btn" onclick="loadAdminTasks()">刷新</button></div>
            <table>
              <thead><tr><th>Task ID</th><th>服务</th><th>路由</th><th>状态</th><th>错误码</th><th>创建时间</th></tr></thead>
              <tbody>\${rows || '<tr><td colspan="6">暂无任务</td></tr>'}</tbody>
            </table>
          </div>
        \`;
      } catch (e) { toast(e.message); }
    }

    async function loadAdminSystem() {
      try {
        const data = await api("/v1/admin/system");
        document.getElementById("view-system").innerHTML = \`
          <div class="stats">
            <div class="card"><div class="stat-num">\${data.online_connections}</div><div class="stat-label">活跃 WSS 连接</div></div>
            <div class="card"><div class="stat-num">\${data.counts.pendingMessagesTotal}</div><div class="stat-label">待投递持久化消息</div></div>
            <div class="card"><div class="stat-num">\${data.db_ready ? "OK" : "ERROR"}</div><div class="stat-label">数据库状态</div></div>
            <div class="card"><div class="stat-num">v\${esc(data.version)}</div><div class="stat-label">中心版本</div></div>
          </div>
          <div class="card">
            <h2>系统元信息与最近审计</h2>
            <pre>\${esc(JSON.stringify(data, null, 2))}</pre>
          </div>
        \`;
      } catch (e) { toast(e.message); }
    }

    (async () => {
      await checkAdminSession();
      await loadHome();
    })();
  </script>
</body>
</html>`;
}
