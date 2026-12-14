export function renderLocalConsoleHtml(token: string): string {
  const safeToken = JSON.stringify(token);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>我的 Hub 管理台 · APID</title>
  <style>
    :root {
      --bg: #f6f4ef;
      --surface: #ffffff;
      --surface-soft: #faf8f4;
      --ink: #18181b;
      --muted: #64615a;
      --border: #e6e1d6;
      --accent: #1d4ed8;
      --accent-hover: #1e40af;
      --accent-soft: #eff6ff;
      --ok-bg: #e7f6ec;
      --ok-ink: #15803d;
      --warn-bg: #fef3c7;
      --warn-ink: #92400e;
      --err-bg: #fee2e2;
      --err-ink: #b91c1c;
      --owner-bg: #ede9fe;
      --owner-ink: #5b21b6;
      --radius: 14px;
      --shadow: 0 1px 2px rgba(24, 24, 27, 0.04), 0 6px 20px rgba(24, 24, 27, 0.03);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    header {
      background: rgba(255, 255, 255, 0.94);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 20;
    }
    .topbar {
      max-width: 1120px;
      margin: 0 auto;
      padding: 12px 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .brand-mark {
      width: 30px;
      height: 30px;
      border-radius: 9px;
      background: var(--accent);
      color: #fff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 14px;
      letter-spacing: -0.5px;
    }
    .brand-title {
      font-weight: 700;
      font-size: 15px;
      line-height: 1.2;
    }
    .brand-sub {
      font-size: 12px;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      display: inline-block;
    }
    .dot-ok { background: #16a34a; }
    .dot-warn { background: #d97706; }
    .dot-neutral { background: #a1a1aa; }
    nav {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    .tab-btn {
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      padding: 7px 14px;
      border-radius: 9px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background 0.15s, color 0.15s;
    }
    .tab-btn:hover { color: var(--ink); background: var(--surface-soft); }
    .tab-btn.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: #bfdbfe;
    }
    .wrap {
      max-width: 1120px;
      margin: 0 auto;
      padding: 24px 20px 72px;
    }
    .panel { display: none; }
    .panel.active { display: block; }
    .page-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 18px;
    }
    .page-head h1 {
      margin: 0 0 4px;
      font-size: 22px;
      font-weight: 700;
      letter-spacing: -0.3px;
    }
    .page-head p {
      margin: 0;
      font-size: 14px;
      color: var(--muted);
    }
    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
      gap: 16px;
    }
    .grid-4 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 20px;
      margin-bottom: 16px;
      box-shadow: var(--shadow);
    }
    .card-soft {
      background: var(--surface-soft);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
    }
    .card h2 { margin: 0 0 6px; font-size: 17px; font-weight: 700; }
    .card h3 { margin: 0 0 4px; font-size: 15px; font-weight: 700; }
    .helper { font-size: 13px; color: var(--muted); margin: 0 0 12px; }
    .stat-num { font-size: 24px; font-weight: 700; line-height: 1.25; }
    .stat-label { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }
    .b-ok { background: var(--ok-bg); color: var(--ok-ink); }
    .b-warn { background: var(--warn-bg); color: var(--warn-ink); }
    .b-err { background: var(--err-bg); color: var(--err-ink); }
    .b-owner { background: var(--owner-bg); color: var(--owner-ink); }
    .b-neutral { background: #efece5; color: var(--muted); }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      word-break: break-all;
    }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 14px;
    }
    button.btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      padding: 8px 14px;
      border-radius: 9px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s, color 0.15s;
    }
    button.btn:hover { border-color: var(--accent); color: var(--accent); }
    button.btn:disabled { opacity: 0.55; cursor: not-allowed; }
    button.btn-primary {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
    }
    button.btn-primary:hover { background: var(--accent-hover); color: #fff; }
    button.btn-danger {
      background: var(--err-bg);
      color: var(--err-ink);
      border-color: #fecaca;
    }
    button.btn-danger:hover { border-color: #ef4444; color: #991b1b; }
    button.btn-soft {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: #bfdbfe;
    }
    label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      margin: 12px 0 5px;
    }
    input[type="text"],
    input[type="number"],
    input[type="url"],
    input:not([type]),
    textarea,
    select {
      width: 100%;
      padding: 9px 11px;
      border: 1px solid var(--border);
      border-radius: 9px;
      font: inherit;
      font-size: 13px;
      background: #fff;
      color: var(--ink);
    }
    input:focus, textarea:focus, select:focus {
      outline: 2px solid #bfdbfe;
      border-color: var(--accent);
    }
    textarea { min-height: 76px; resize: vertical; }
    .choice-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 10px;
      margin-top: 6px;
    }
    .choice-card {
      border: 1.5px solid var(--border);
      background: var(--surface);
      border-radius: 11px;
      padding: 11px 13px;
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
      text-align: left;
    }
    .choice-card:hover { border-color: #93c5fd; }
    .choice-card.selected {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
    .choice-card.disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    .choice-title { font-size: 13px; font-weight: 700; color: var(--ink); }
    .choice-desc { font-size: 12px; color: var(--muted); margin-top: 3px; line-height: 1.45; }
    .chip-wrap {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 6px;
    }
    .chip-check {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border: 1px solid var(--border);
      border-radius: 999px;
      font-size: 12px;
      background: var(--surface-soft);
      cursor: pointer;
      user-select: none;
    }
    .chip-check input { width: auto; margin: 0; }
    .notice {
      border-radius: 10px;
      padding: 10px 13px;
      font-size: 13px;
      margin-top: 10px;
      line-height: 1.5;
    }
    .notice-info { background: var(--accent-soft); color: #1e3a8a; border: 1px solid #bfdbfe; }
    .notice-warn { background: #fffbeb; color: var(--warn-ink); border: 1px solid #fcd34d; }
    .notice-err { background: var(--err-bg); color: var(--err-ink); border: 1px solid #fecaca; }
    .approval-banner {
      border: 1.5px solid #f59e0b;
      background: #fffbeb;
      border-radius: 14px;
      padding: 16px 18px;
      margin-bottom: 14px;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      text-align: left;
      padding: 10px 8px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th { font-size: 12px; color: var(--muted); font-weight: 600; }
    details {
      margin-top: 12px;
      border-top: 1px dashed var(--border);
      padding-top: 10px;
    }
    summary {
      cursor: pointer;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      user-select: none;
    }
    summary:hover { color: var(--accent); }
    pre {
      margin: 8px 0 0;
      padding: 10px 12px;
      background: #f2efe8;
      border-radius: 9px;
      font-size: 12px;
      overflow-x: auto;
      max-height: 240px;
    }
    .subtabs {
      display: inline-flex;
      background: #efece5;
      padding: 3px;
      border-radius: 10px;
      gap: 4px;
      margin-bottom: 14px;
    }
    .subtab {
      border: none;
      background: transparent;
      padding: 6px 14px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
    }
    .subtab.active {
      background: var(--surface);
      color: var(--ink);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
    }
    .toast {
      position: fixed;
      right: 20px;
      bottom: 20px;
      background: #18181b;
      color: #fff;
      padding: 11px 16px;
      border-radius: 10px;
      font-size: 13px;
      max-width: 420px;
      opacity: 0;
      transform: translateY(8px);
      transition: opacity 0.2s, transform 0.2s;
      pointer-events: none;
      z-index: 50;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    .field-row {
      display: grid;
      grid-template-columns: 1.4fr 1fr auto auto;
      gap: 8px;
      align-items: center;
      margin-top: 8px;
    }
  </style>
</head>
<body>
  <header>
    <div class="topbar">
      <div class="brand">
        <div class="brand-mark">H</div>
        <div>
          <div class="brand-title" id="top-hub-name">我的 Hub 管理台</div>
          <div class="brand-sub" id="top-center-status"><span class="dot dot-neutral"></span>正在读取状态...</div>
        </div>
      </div>
      <nav>
        <button class="tab-btn active" data-tab="overview">总览与联网</button>
        <button class="tab-btn" data-tab="agents">本机助手</button>
        <button class="tab-btn" data-tab="services">对外服务</button>
        <button class="tab-btn" data-tab="tasks">来单与记录 <span id="pending-pill"></span></button>
      </nav>
    </div>
  </header>

  <main class="wrap">
    <section id="tab-overview" class="panel active"></section>
    <section id="tab-agents" class="panel"></section>
    <section id="tab-services" class="panel"></section>
    <section id="tab-tasks" class="panel"></section>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    const TOKEN = ${safeToken};
    let state = null;
    let activeTab = "overview";
    let showCreator = false;
    let creatorMode = "template";
    let customPreset = "text";
    let customTier = "L0";
    let customVisibility = "federated";
    let customAcceptMode = "auto_trusted_and_federated";
    let customRuntimeBinding = "";
    let customExtraFields = [];
    let showExtraFields = false;
    let customDraftName = "";
    let customDraftSummary = "";
    let customDraftCap = "100";
    let customDraftBudget = "5.00";

    const TIER_RANK = { L0: 0, L1: 1, L2: 2, L3_OWNER: 3 };

    const TIER_INFO = {
      L0: {
        label: "安全文字模式",
        short: "仅看文字并回复，不碰电脑文件与命令",
        badgeClass: "b-ok",
        allowedVisibilities: ["private_trust_only", "federated", "public_directory"],
      },
      L1: {
        label: "只读目录模式",
        short: "只能读取隔离工作文件夹，不可修改文件",
        badgeClass: "b-warn",
        allowedVisibilities: ["private_trust_only", "federated"],
      },
      L2: {
        label: "独立沙箱模式",
        short: "在系统隔离沙箱里跑代码与测试，碰不到个人文件",
        badgeClass: "b-ok",
        allowedVisibilities: ["private_trust_only", "federated", "public_directory"],
      },
      L3_OWNER: {
        label: "整机全权模式",
        short: "完整使用本机读写与命令行权限（仅限本人名下设备）",
        badgeClass: "b-owner",
        allowedVisibilities: ["private_trust_only"],
      },
    };

    const VISIBILITY_INFO = {
      private_trust_only: {
        label: "仅自己名下设备",
        desc: "只允许你自己的电脑或同机主节点调用，公网目录不可见",
      },
      federated: {
        label: "联邦内伙伴",
        desc: "同联邦中心里已加入的伙伴节点可以发现并调用",
      },
      public_directory: {
        label: "公网所有人",
        desc: "展示在公开目录，任何人均可按限额调用",
      },
    };

    const RUNTIME_BASE_NAME = {
      pi: "Pi",
      dsh: "DeepSeek Harness",
      hermes: "Hermes",
      codex: "Codex",
      antigravity: "Antigravity",
      workbuddy: "WorkBuddy",
    };

    const RUNTIME_FRIENDLY = {
      "pi-isolated": "Pi",
      "pi-owner-worker": "Pi（独立全权绑定）",
      "dsh-isolated": "DeepSeek Harness",
      "hermes-isolated": "Hermes",
      "codex-isolated": "Codex",
      "antigravity-isolated": "Antigravity",
      "workbuddy-isolated": "WorkBuddy",
    };

    const TASK_STATE_LABEL = {
      delivered: { text: "已完成", cls: "b-ok" },
      pending_approval: { text: "待我确认", cls: "b-warn" },
      running: { text: "执行中", cls: "b-warn" },
      queued: { text: "排队中", cls: "b-neutral" },
      rejected: { text: "已拒绝", cls: "b-err" },
      failed: { text: "执行失败", cls: "b-err" },
      cancelled: { text: "已取消", cls: "b-neutral" },
    };

    function esc(v) {
      return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function formatUsd(cents) {
      const n = Number(cents || 0) / 100;
      return "$" + n.toFixed(2);
    }

    function runtimeDisplayName(bindingId, runtimeType, tier) {
      const base = RUNTIME_FRIENDLY[bindingId] || RUNTIME_BASE_NAME[runtimeType] || bindingId;
      const t = TIER_INFO[tier]?.label || "";
      return t ? base + "（最高权限：" + t + "）" : base;
    }

    function computeAcceptMode(visibility, requireApproval) {
      if (requireApproval) return "manual_only";
      if (visibility === "private_trust_only") return "auto_trusted";
      if (visibility === "public_directory") return "auto_all";
      return "auto_trusted_and_federated";
    }

    function checkRuleHint(runtimeTier, tier, visibility, requireApproval) {
      if ((TIER_RANK[runtimeTier] ?? 0) < (TIER_RANK[tier] ?? 0)) {
        const rtLabel = TIER_INFO[runtimeTier]?.label || runtimeTier;
        const needLabel = TIER_INFO[tier]?.label || tier;
        return {
          ok: false,
          msg: "所选助手当前最高只被授予「" + rtLabel + "」，无法承载「" + needLabel + "」服务；请先到「本机助手」页面提升该助手的权限等级。",
        };
      }
      if (tier === "L3_OWNER" && visibility !== "private_trust_only") {
        return { ok: false, msg: "为保护你的电脑安全，「整机全权模式」只允许设为「仅自己名下设备」，不能对外公开。" };
      }
      if (tier === "L1" && visibility === "public_directory") {
        return { ok: false, msg: "「只读目录模式」不能对公网所有人开放；请改为「仅自己名下设备」或「联邦内伙伴」。" };
      }
      if (tier === "L1" && visibility === "federated" && !requireApproval) {
        return { ok: false, msg: "「只读目录模式」向联邦伙伴开放时，必须开启「每单需我手动确认」。" };
      }
      return { ok: true, msg: "" };
    }

    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      clearTimeout(window.__toastTimer);
      window.__toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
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
        const msg = data?.error?.message || data?.error || ("请求失败（" + res.status + "）");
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
        if (!customRuntimeBinding && state.runtimes?.length > 0) {
          customRuntimeBinding = state.runtimes[0].bindingId;
          customTier = state.runtimes[0].maxIsolationTier;
        }
        renderAll();
      } catch (err) {
        showToast("加载失败：" + err.message);
      }
    }

    function renderAll() {
      const id = state.identity || {};
      const center = state.center || { configured: false, connected: false };
      const hubDisplay = center.hubName || id.displayName || "我的 Hub";
      document.getElementById("top-hub-name").textContent = hubDisplay + " · 管理台";
      document.getElementById("top-center-status").innerHTML = center.configured
        ? center.connected
          ? '<span class="dot dot-ok"></span>已连上联邦中心 · 在线接单中'
          : '<span class="dot dot-warn"></span>联邦中心连接中 / 离线'
        : '<span class="dot dot-neutral"></span>仅本机运行（未连接公网联邦中心）';

      const pendingCount = state?.costSummary?.pendingApprovalCount || 0;
      document.getElementById("pending-pill").innerHTML =
        pendingCount > 0 ? '<span class="badge b-warn">' + pendingCount + "</span>" : "";

      renderOverviewTab();
      renderAgentsTab();
      renderServicesTab();
      renderTasksTab();
    }

    function renderOverviewTab() {
      const id = state.identity || {};
      const cs = state.costSummary || {};
      const center = state.center || { configured: false, connected: false };
      const paused = id.status === "paused";
      const activeServicesCount = (state.services || []).filter((s) => s.acceptingTasks).length;

      const centerCard = center.configured
        ? \`<div class="card">
            <div class="row">
              <div>
                <h2>公网联邦中心联网</h2>
                <p class="helper" style="margin-bottom:0;">跨网络、免 VPN 让其他电脑和伙伴发现并调用你的服务。</p>
              </div>
              <span class="badge \${center.connected ? "b-ok" : "b-warn"}">\${center.connected ? "已在线" : "重连中"}</span>
            </div>
            <div class="card-soft" style="margin-top:12px;">
              <div class="row">
                <div>
                  <div style="font-weight:700;font-size:14px;">Hub 名称：\${esc(center.hubName || "-")}</div>
                  <div style="font-size:12px;color:var(--muted);margin-top:2px;">中心地址：\${esc(center.centerUrl || "-")} · 目录同步版本 v\${esc(center.catalogRevision ?? 0)}</div>
                </div>
                <button class="btn btn-primary" onclick="syncCenterNow()">立即同步服务目录</button>
              </div>
              \${center.lastError ? '<div class="notice notice-warn">最近连接提示：' + esc(center.lastError) + "</div>" : ""}
            </div>
            <details>
              <summary>更换联邦中心或重新输入邀请码</summary>
              <label>联邦中心网址</label>
              <input id="center-url" value="\${esc(center.centerUrl || "")}" placeholder="https://..." />
              <label>管理员签发的一次性邀请码</label>
              <input id="center-token" placeholder="粘贴 enr_ 开头的一次性令牌" />
              <label>Hub 名称（留空则自动采用邀请码上的名称）</label>
              <input id="center-name" placeholder="可选，留空即可" />
              <div class="actions"><button class="btn" onclick="registerCenter()">重新接入中心</button></div>
            </details>
          </div>\`
        : \`<div class="card">
            <div class="row">
              <h2>接入公网联邦中心</h2>
              <span class="badge b-neutral">未接入</span>
            </div>
            <p class="helper">输入联邦中心地址和管理员发给你的 10 分钟一次性邀请码，即可让你的其他电脑或伙伴跨网络调用这里提供的服务，无需配置路由器端口或 VPN。</p>
            <label>联邦中心网址</label>
            <input id="center-url" placeholder="例如 https://your-center.example.com" />
            <label>一次性邀请码</label>
            <input id="center-token" placeholder="粘贴 enr_ 开头的一次性令牌" />
            <label>Hub 名称（留空则采用管理员设定的名称）</label>
            <input id="center-name" placeholder="可选，例如 home-pc" />
            <div class="actions">
              <button class="btn btn-primary" onclick="registerCenter()">接入并上线</button>
            </div>
          </div>\`;

      document.getElementById("tab-overview").innerHTML = \`
        <div class="page-head">
          <div>
            <h1>我的 Hub 总览</h1>
            <p>在这里统一控制这台电脑是否对外接单、联网状态以及对外展示的个人名片。</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn \${paused ? "btn-primary" : "btn-danger"}" onclick="togglePauseAll(\${paused})">
              \${paused ? "恢复全部接单" : "一键暂停全部接单"}
            </button>
            <button class="btn" onclick="window.open('/public-card?token=' + encodeURIComponent(TOKEN), '_blank')">预览对外名片</button>
            <button class="btn" onclick="exportCard()">导出离线名片</button>
          </div>
        </div>

        <div class="grid-4">
          <div class="card" style="margin-bottom:0;">
            <div class="stat-num" style="color:\${paused ? "var(--warn-ink)" : "var(--ok-ink)"};">\${paused ? "已总暂停" : "正常接单"}</div>
            <div class="stat-label">本机接单总开关</div>
          </div>
          <div class="card" style="margin-bottom:0;">
            <div class="stat-num">\${(state.runtimes || []).length}</div>
            <div class="stat-label">已启用的本机助手</div>
          </div>
          <div class="card" style="margin-bottom:0;">
            <div class="stat-num">\${activeServicesCount} / \${(state.services || []).length}</div>
            <div class="stat-label">接单中 / 全部服务</div>
          </div>
          <div class="card" style="margin-bottom:0;">
            <div class="stat-num">\${cs.todayTasks || 0} 单 · \${formatUsd(cs.todayCostMinor || 0)}</div>
            <div class="stat-label">今日任务量与估算费用</div>
          </div>
        </div>

        <div class="grid-2">
          <div>\${centerCard}</div>
          <div class="card">
            <h2>对外名片信息</h2>
            <p class="helper">别人查看你的节点名片或搜索服务时，会看到以下介绍。</p>
            <label>显示名称</label>
            <input id="f-name" value="\${esc(id.displayName || "")}" placeholder="例如 我的个人 AI 工作站" />
            <label>一句话定位</label>
            <input id="f-headline" value="\${esc(id.headline || "")}" placeholder="例如 专注代码审查、文档整理与自动化测试" />
            <label>详细介绍</label>
            <textarea id="f-bio" placeholder="简单介绍一下这个节点擅长做什么">\${esc(id.bio || "")}</textarea>
            <div class="grid-2" style="gap:10px;">
              <div>
                <label>擅长领域（逗号分隔）</label>
                <input id="f-domains" value="\${esc((id.domains || []).join(", "))}" />
              </div>
              <div>
                <label>常用语言（逗号分隔）</label>
                <input id="f-langs" value="\${esc((id.languages || []).join(", "))}" />
              </div>
            </div>
            <div class="actions">
              <button class="btn btn-primary" onclick="saveProfile()">保存名片资料</button>
            </div>
            <details>
              <summary>查看防伪身份编号与技术详情</summary>
              <div style="margin-top:8px;font-size:12px;color:var(--muted);">
                <div><strong>唯一身份编号 (AID)：</strong><span class="mono">\${esc(id.aid || "-")}</span></div>
                <div style="margin-top:4px;"><strong>公钥指纹：</strong><span class="mono">\${esc(id.fingerprint || "-")}</span></div>
                \${center.hubId ? '<div style="margin-top:4px;"><strong>联邦 Hub ID：</strong><span class="mono">' + esc(center.hubId) + "</span></div>" : ""}
              </div>
            </details>
          </div>
        </div>
      \`;
    }

    function renderAgentsTab() {
      const detectedMap = {};
      for (const d of state.detectedAgents || []) {
        detectedMap[d.runtimeType] = d;
      }
      const boundByType = {};
      for (const r of state.runtimes || []) {
        if (!boundByType[r.runtimeType] || r.bindingId.endsWith("-isolated")) {
          boundByType[r.runtimeType] = r;
        }
      }

      const cards = [
        {
          target: "pi",
          title: "Pi",
          defaultTier: "L0",
          desc: "轻量高效的本机命令行助手；授予对应权限后，可分别以纯文字、只读目录、系统隔离沙箱或整机全权模式接单。",
        },
        {
          target: "dsh",
          title: "DeepSeek Harness",
          defaultTier: "L1",
          desc: "支持多模型路由与结构化分析的本机助手；可根据需要授予纯文字、只读目录、独立沙箱或整机全权权限。",
        },
        {
          target: "hermes",
          title: "Hermes",
          defaultTier: "L2",
          desc: "擅长多步骤工具执行与自动化验证的本机助手；可授予纯文字、只读目录、独立沙箱或整机全权权限。",
        },
        {
          target: "codex",
          title: "Codex",
          defaultTier: "L2",
          desc: "OpenAI Codex CLI 工程助手；自带沙箱隔离策略，可根据你授予的权限承担代码审查、沙箱实测或整机开发任务。",
        },
        {
          target: "antigravity",
          title: "Antigravity",
          defaultTier: "L2",
          desc: "Antigravity CLI（agy）智能助手；支持沙箱执行模式与整机全权模式，可接单也可通过插件调用外部节点。",
        },
        {
          target: "workbuddy",
          title: "WorkBuddy",
          defaultTier: "L0",
          desc: "WorkBuddy 桌面助手；支持一键安装调用插件直接指挥其他 Hub 的助手干活，配置 CLI 后也可对外接单。",
        },
      ];

      const agentCardsHtml = cards
        .map((c) => {
          const det = detectedMap[c.target] || { installed: false, supportedTiers: ["L0", "L1", "L2", "L3_OWNER"] };
          const bound = boundByType[c.target];
          const currentTier = bound ? bound.maxIsolationTier : c.defaultTier;
          const tInfo = TIER_INFO[currentTier] || TIER_INFO.L0;
          const supported = det.supportedTiers || ["L0", "L1", "L2", "L3_OWNER"];
          const statusBadge = bound
            ? '<span class="badge b-ok">已启用</span>'
            : det.installed
              ? '<span class="badge b-neutral">已安装 · 未启用</span>'
              : '<span class="badge b-err">本机未安装</span>';
          const tierOptions = ["L0", "L1", "L2", "L3_OWNER"]
            .filter((tk) => supported.includes(tk))
            .map(
              (tk) =>
                '<option value="' +
                tk +
                '" ' +
                (currentTier === tk ? "selected" : "") +
                ">" +
                esc(TIER_INFO[tk].label + " — " + TIER_INFO[tk].short) +
                "</option>",
            )
            .join("");
          return \`<div class="card" style="margin-bottom:0;display:flex;flex-direction:column;justify-content:space-between;">
            <div>
              <div class="row">
                <h3>\${esc(c.title)}</h3>
                \${statusBadge}
              </div>
              <div style="margin:6px 0 8px;">
                \${bound ? '<span class="badge ' + tInfo.badgeClass + '">当前上限：' + esc(tInfo.label) + "</span>" : ""}
                \${det.installed ? '<span style="font-size:12px;color:var(--muted);margin-left:' + (bound ? "8px" : "0") + ';">版本：' + esc(det.version || "已就绪") + "</span>" : ""}
              </div>
              <p class="helper" style="margin-bottom:8px;">\${esc(c.desc)}</p>
              \${c.target === "workbuddy" && det.notes && det.notes.length ? '<div class="notice notice-info" style="margin-top:6px;margin-bottom:8px;font-size:12px;">' + det.notes.map((n) => esc(n)).join("<br/>") + "</div>" : ""}
              <label>授予最高权限等级（权限与助手解耦，随时可调）</label>
              <select id="agent-tier-\${c.target}" \${det.installed ? "" : "disabled"}>
                \${tierOptions}
              </select>
            </div>
            <div class="actions">
              <button class="btn \${bound ? "btn-soft" : "btn-primary"}" \${det.installed ? "" : "disabled"} onclick="enableAgent('\${c.target}')">
                \${bound ? "保存权限并刷新" : det.installed ? "按所选权限启用" : "本机未检测到安装"}
              </button>
            </div>
          </div>\`;
        })
        .join("");

      document.getElementById("tab-agents").innerHTML = \`
        <div class="page-head">
          <div>
            <h1>本机助手与权限授予</h1>
            <p>权限是赋予给助手的能力上限：先在这里决定每个助手最高能做什么，再到「对外服务」自由绑定具体业务服务。</p>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:18px;">
          \${agentCardsHtml}
        </div>

        <div class="card">
          <h2>让本机日常助手学会调用外部服务</h2>
          <p class="helper">点一下按钮，就会把调用插件自动写入你日常使用的助手配置文件（写入前自动生成备份，不影响原有插件）。配置后重启对应助手会话即可在对话里直接调用本机与联邦网络中的服务。</p>
          <div class="actions">
            <button class="btn btn-primary" onclick="installMcp('all')">一键为全部已安装助手配置</button>
            <button class="btn" onclick="installMcp('pi')">Pi</button>
            <button class="btn" onclick="installMcp('dsh')">DeepSeek Harness</button>
            <button class="btn" onclick="installMcp('hermes')">Hermes</button>
            <button class="btn" onclick="installMcp('codex')">Codex</button>
            <button class="btn" onclick="installMcp('antigravity')">Antigravity</button>
            <button class="btn" onclick="installMcp('workbuddy')">WorkBuddy</button>
          </div>
          <div id="mcp-install-result"></div>
        </div>
      \`;
    }

    function renderCreatorPanel() {
      if (!showCreator) return "";
      const runtimes = state.runtimes || [];
      const templates = state.templates || [];
      const packs = state.knowledgePacks || [];

      const templateCards = templates
        .map((t) => {
          const tInfo = TIER_INFO[t.requiredIsolationTier] || { label: t.requiredIsolationTier, badgeClass: "b-neutral" };
          const vInfo = VISIBILITY_INFO[t.visibility] || { label: t.visibility };
          const hasRuntime = runtimes.some((r) => r.bindingId === t.recommendedRuntime);
          return \`<div class="card-soft" style="display:flex;flex-direction:column;justify-content:space-between;">
            <div>
              <div class="row">
                <strong>\${esc(t.name)}</strong>
                <span class="badge \${tInfo.badgeClass}">\${esc(tInfo.label)}</span>
              </div>
              <p class="helper" style="margin:6px 0 8px;">\${esc(t.summary)}</p>
              <div style="font-size:12px;color:var(--muted);">
                默认助手：\${esc(runtimeDisplayName(t.recommendedRuntime))} · 可见范围：\${esc(vInfo.label)}
              </div>
            </div>
            <div class="actions">
              <button class="btn btn-primary" \${hasRuntime ? "" : "disabled"} onclick="createFromTemplate('\${esc(t.templateId)}')">
                \${hasRuntime ? "一键创建并上架" : "请先在「本机助手」启用对应助手"}
              </button>
            </div>
          </div>\`;
        })
        .join("");

      const selectedRt = runtimes.find((r) => r.bindingId === customRuntimeBinding) || runtimes[0];
      const rtTier = selectedRt ? selectedRt.maxIsolationTier : "L0";
      const customRequireApproval = customAcceptMode === "manual_only";
      const ruleCheck = checkRuleHint(rtTier, customTier, customVisibility, customRequireApproval);

      const rtOptions = runtimes
        .map((r) => \`<option value="\${esc(r.bindingId)}" \${r.bindingId === customRuntimeBinding ? "selected" : ""}>\${esc(runtimeDisplayName(r.bindingId, r.runtimeType, r.maxIsolationTier))}</option>\`)
        .join("");

      const tierCards = ["L0", "L1", "L2", "L3_OWNER"]
        .map((tk) => {
          const info = TIER_INFO[tk];
          const isSelected = customTier === tk;
          return \`<button type="button" class="choice-card \${isSelected ? "selected" : ""}" onclick="pickCustomTier('\${tk}')">
            <div class="choice-title">\${esc(info.label)}</div>
            <div class="choice-desc">\${esc(info.short)}</div>
          </button>\`;
        })
        .join("");

      const presetCards = [
        { id: "text", title: "接收一段文字", desc: "适合文档总结、翻译、润色、PRD 评审等" },
        { id: "code", title: "接收代码片段", desc: "适合代码审查、漏洞检查、重构建议等" },
        { id: "prompt", title: "接收一条任务指令", desc: "适合远程干活、跑脚本、多步骤工程任务" },
      ]
        .map((p) => \`<button type="button" class="choice-card \${customPreset === p.id ? "selected" : ""}" onclick="pickCustomPreset('\${p.id}')">
          <div class="choice-title">\${esc(p.title)}</div>
          <div class="choice-desc">\${esc(p.desc)}</div>
        </button>\`)
        .join("");

      const extraFieldsHtml = customExtraFields
        .map(
          (f, idx) => \`<div class="field-row">
            <input placeholder="英文参数名（如 language）" value="\${esc(f.name)}" oninput="customExtraFields[\${idx}].name = this.value" />
            <select onchange="customExtraFields[\${idx}].type = this.value">
              <option value="string" \${f.type === "string" ? "selected" : ""}>文字</option>
              <option value="number" \${f.type === "number" ? "selected" : ""}>数字</option>
              <option value="boolean" \${f.type === "boolean" ? "selected" : ""}>开关（是/否）</option>
            </select>
            <label class="chip-check" style="margin:0;"><input type="checkbox" \${f.required ? "checked" : ""} onchange="customExtraFields[\${idx}].required = this.checked" />必填</label>
            <button type="button" class="btn btn-danger" onclick="removeExtraField(\${idx})">移除</button>
          </div>\`,
        )
        .join("");

      const kpChips = packs
        .map((k) => \`<label class="chip-check"><input type="checkbox" class="new-svc-kp" value="\${esc(k.name)}" /> \${esc(k.name)}</label>\`)
        .join("");

      return \`<div class="card" style="border:1.5px solid #93c5fd;">
        <div class="row">
          <h2>添加新服务</h2>
          <button class="btn" onclick="toggleCreator(false)">收起</button>
        </div>
        <div class="subtabs" style="margin-top:10px;">
          <button class="subtab \${creatorMode === "template" ? "active" : ""}" onclick="switchCreatorMode('template')">从现成场景快速添加</button>
          <button class="subtab \${creatorMode === "custom" ? "active" : ""}" onclick="switchCreatorMode('custom')">自定义新服务（简易模式）</button>
        </div>

        \${creatorMode === "template"
          ? '<div class="grid-2">' + templateCards + "</div>"
          : \`<div>
              <div class="grid-2">
                <div>
                  <label>服务名称</label>
                  <input id="new-svc-name" value="\${esc(customDraftName)}" oninput="customDraftName = this.value" placeholder="例如：PRD 文档评审助手" />
                  <label>帮对方做什么（一句话说明用途）</label>
                  <textarea id="new-svc-summary" oninput="customDraftSummary = this.value" placeholder="例如：阅读提交的需求文档草稿，指出逻辑漏洞、边界缺失和改进建议。">\${esc(customDraftSummary)}</textarea>
                </div>
                <div>
                  <label>交给哪个本机助手执行</label>
                  <select id="new-svc-runtime" onchange="onChangeCustomRuntime(this.value)">
                    \${rtOptions || '<option value="">请先去「本机助手」启用至少一个助手</option>'}
                  </select>
                  <div class="grid-2" style="gap:10px;">
                    <div>
                      <label>谁能调用</label>
                      <select id="new-svc-vis" onchange="onChangeCustomVis(this.value)">
                        <option value="private_trust_only" \${customVisibility === "private_trust_only" ? "selected" : ""}>仅自己名下设备</option>
                        <option value="federated" \${customVisibility === "federated" ? "selected" : ""}>联邦内伙伴</option>
                        <option value="public_directory" \${customVisibility === "public_directory" ? "selected" : ""}>公网所有人</option>
                      </select>
                    </div>
                    <div>
                      <label>接单方式</label>
                      <select id="new-svc-approval" onchange="onChangeCustomApproval(this.value)">
                        <option value="auto" \${!customRequireApproval ? "selected" : ""}>自动接单</option>
                        <option value="manual" \${customRequireApproval ? "selected" : ""}>每单需我确认</option>
                      </select>
                    </div>
                  </div>
                  <div class="grid-2" style="gap:10px;">
                    <div>
                      <label>每日最多接单数</label>
                      <input type="number" id="new-svc-cap" value="\${esc(customDraftCap)}" oninput="customDraftCap = this.value" min="1" />
                    </div>
                    <div>
                      <label>每日费用上限（美元）</label>
                      <input type="number" step="0.5" id="new-svc-budget" value="\${esc(customDraftBudget)}" oninput="customDraftBudget = this.value" min="0" />
                    </div>
                  </div>
                </div>
              </div>

              <label>安全权限等级（决定助手能碰到电脑里的哪些东西）</label>
              <div class="choice-grid">\${tierCards}</div>

              \${ruleCheck.ok
                ? (customTier === "L3_OWNER"
                    ? '<div class="notice notice-info">整机全权模式拥有这台电脑的完整读写与命令行权限，系统已自动限定为「仅自己名下设备」可用，公网目录完全不可见。</div>'
                    : "")
                : '<div class="notice notice-err">' + esc(ruleCheck.msg) + "</div>"}

              <label>这个服务需要对方提交什么内容？（简易模式）</label>
              <div class="choice-grid">\${presetCards}</div>

              \${packs.length > 0 ? '<label>勾选参考的工作守则（可选）</label><div class="chip-wrap">' + kpChips + "</div>" : ""}

              <details \${showExtraFields ? "open" : ""} ontoggle="showExtraFields = this.open">
                <summary>需要更精细控制？展开自定义额外输入字段（高级）</summary>
                <p class="helper" style="margin-top:6px;">可在上述默认输入之外，额外补充参数字段（例如要求调用方附带目标语言或输出风格）。</p>
                \${extraFieldsHtml}
                <div class="actions"><button type="button" class="btn" onclick="addExtraField()">+ 增加一个输入字段</button></div>
              </details>

              <div class="actions">
                <button class="btn btn-primary" \${ruleCheck.ok && runtimes.length > 0 ? "" : "disabled"} onclick="createCustomService()">创建并自动自测上架</button>
              </div>
            </div>\`}
      </div>\`;
    }

    function renderServicesTab() {
      const packs = state.knowledgePacks || [];
      const runtimes = state.runtimes || [];
      const services = state.services || [];

      const servicesHtml = services
        .map((s) => {
          const m = s.manifest;
          const p = s.localPolicy;
          const ds = s.dailyStats || { taskCount: 0, totalModelCostMinor: 0 };
          const tInfo = TIER_INFO[m.requiredIsolationTier] || { label: m.requiredIsolationTier, badgeClass: "b-neutral" };
          const vInfo = VISIBILITY_INFO[m.visibility] || { label: m.visibility };
          const isManual = p.acceptMode === "manual_only";
          const statusLabel =
            s.lifecycleState === "retired"
              ? { text: "已下架", cls: "b-err" }
              : s.acceptingTasks
                ? { text: "接单中", cls: "b-ok" }
                : s.lifecycleState === "paused"
                  ? { text: "已暂停", cls: "b-warn" }
                  : { text: "待上架", cls: "b-neutral" };

          const rtSelectOpts = runtimes
            .map((r) => \`<option value="\${esc(r.bindingId)}" \${r.bindingId === p.runtimeBinding ? "selected" : ""}>\${esc(runtimeDisplayName(r.bindingId, r.runtimeType, r.maxIsolationTier))}</option>\`)
            .join("");

          const selectedKps = new Set(p.knowledgePackRefs || []);
          const kpCheckboxes = packs
            .map(
              (k) => \`<label class="chip-check"><input type="checkbox" class="svc-kp-\${esc(s.serviceId)}" value="\${esc(k.name)}" \${selectedKps.has(k.name) ? "checked" : ""} /> \${esc(k.name)}</label>\`,
            )
            .join("");

          const boundRt = runtimes.find((r) => r.bindingId === p.runtimeBinding);
          const ruleHint = checkRuleHint(
            boundRt ? boundRt.maxIsolationTier : m.requiredIsolationTier,
            m.requiredIsolationTier,
            m.visibility,
            isManual,
          );

          return \`<div class="card">
            <div class="row">
              <div>
                <h3 style="font-size:16px;">\${esc(m.name)}</h3>
                <div style="color:var(--muted);font-size:13px;">\${esc(m.summary)}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <span class="badge \${tInfo.badgeClass}">\${esc(tInfo.label)}</span>
                <span class="badge b-neutral">\${esc(vInfo.label)}</span>
                <span class="badge \${statusLabel.cls}">\${statusLabel.text}</span>
              </div>
            </div>

            <div class="grid-2" style="margin-top:12px;">
              <div>
                <label>服务名称</label>
                <input id="name-\${esc(s.serviceId)}" value="\${esc(m.name)}" />
                <label>用途说明</label>
                <input id="sum-\${esc(s.serviceId)}" value="\${esc(m.summary)}" />
                <div class="grid-2" style="gap:10px;">
                  <div>
                    <label>执行助手</label>
                    <select id="rt-\${esc(s.serviceId)}" onchange="previewServiceGuard('\${esc(s.serviceId)}')">
                      \${rtSelectOpts || '<option value="' + esc(p.runtimeBinding) + '">' + esc(runtimeDisplayName(p.runtimeBinding)) + "</option>"}
                    </select>
                  </div>
                  <div>
                    <label>安全权限等级</label>
                    <select id="tier-\${esc(s.serviceId)}" onchange="previewServiceGuard('\${esc(s.serviceId)}')">
                      <option value="L0" \${m.requiredIsolationTier === "L0" ? "selected" : ""}>安全文字模式</option>
                      <option value="L1" \${m.requiredIsolationTier === "L1" ? "selected" : ""}>只读目录模式</option>
                      <option value="L2" \${m.requiredIsolationTier === "L2" ? "selected" : ""}>独立沙箱模式</option>
                      <option value="L3_OWNER" \${m.requiredIsolationTier === "L3_OWNER" ? "selected" : ""}>整机全权模式</option>
                    </select>
                  </div>
                </div>
              </div>

              <div>
                <div class="grid-2" style="gap:10px;">
                  <div>
                    <label>谁能调用</label>
                    <select id="vis-\${esc(s.serviceId)}" onchange="previewServiceGuard('\${esc(s.serviceId)}')">
                      <option value="private_trust_only" \${m.visibility === "private_trust_only" ? "selected" : ""}>仅自己名下设备</option>
                      <option value="federated" \${m.visibility === "federated" ? "selected" : ""}>联邦内伙伴</option>
                      <option value="public_directory" \${m.visibility === "public_directory" ? "selected" : ""}>公网所有人</option>
                    </select>
                  </div>
                  <div>
                    <label>接单方式</label>
                    <select id="apv-\${esc(s.serviceId)}" onchange="previewServiceGuard('\${esc(s.serviceId)}')">
                      <option value="auto" \${!isManual ? "selected" : ""}>自动接单</option>
                      <option value="manual" \${isManual ? "selected" : ""}>每单需我确认</option>
                    </select>
                  </div>
                </div>
                <div class="grid-2" style="gap:10px;">
                  <div>
                    <label>每日最多接单数（今日已接 \${ds.taskCount} 单）</label>
                    <input type="number" min="1" id="cap-\${esc(s.serviceId)}" value="\${p.dailyTaskCap}" />
                  </div>
                  <div>
                    <label>每日费用上限 · 美元（今日约 \${formatUsd(ds.totalModelCostMinor)}）</label>
                    <input type="number" step="0.5" min="0" id="budget-\${esc(s.serviceId)}" value="\${(Number(p.dailyModelBudgetMinor || 0) / 100).toFixed(2)}" />
                  </div>
                </div>
                <label>关联的工作守则 / 参考资料</label>
                <div class="chip-wrap">
                  \${kpCheckboxes || '<span style="font-size:12px;color:var(--muted);">暂无工作守则，可在页面下方添加</span>'}
                </div>
              </div>
            </div>

            <div id="guard-\${esc(s.serviceId)}">
              \${ruleHint.ok ? "" : '<div class="notice notice-err">' + esc(ruleHint.msg) + "</div>"}
            </div>

            <div class="actions">
              <button class="btn btn-primary" onclick="saveServiceConfig('\${esc(s.serviceId)}')">保存配置并生效</button>
              <button class="btn" onclick="svcAction('\${esc(s.serviceId)}', '\${s.acceptingTasks ? "pause" : "resume"}')">\${s.acceptingTasks ? "暂停接单" : "恢复接单"}</button>
              <button class="btn" onclick="testServiceNow('\${esc(s.serviceId)}')">运行自测</button>
              <button class="btn" onclick="svcAction('\${esc(s.serviceId)}', 'publish')">重新发布</button>
              <button class="btn btn-danger" onclick="svcAction('\${esc(s.serviceId)}', 'retire')">下架</button>
            </div>

            <details>
              <summary>查看技术详情（服务标识、版本与输入格式）</summary>
              <div style="margin-top:8px;font-size:12px;color:var(--muted);">
                服务标识：<span class="mono">\${esc(s.serviceId)}</span> · 当前版本：v\${s.activeVersion} · 单次超时：\${m.limits.timeoutSeconds} 秒
              </div>
              <pre>\${esc(JSON.stringify({ inputSchema: m.inputSchema, outputSchema: m.outputSchema }, null, 2))}</pre>
            </details>
          </div>\`;
        })
        .join("");

      const packsHtml = packs
        .map(
          (k) => \`<tr>
            <td><strong>\${esc(k.name)}</strong></td>
            <td style="color:var(--muted);">\${(k.bytes / 1024).toFixed(1)} KB</td>
            <td style="color:var(--muted);">\${esc(k.preview)}</td>
            <td><button class="btn btn-danger" onclick="deleteKnowledge('\${esc(k.name)}')">删除</button></td>
          </tr>\`,
        )
        .join("");

      document.getElementById("tab-services").innerHTML = \`
        <div class="page-head">
          <div>
            <h1>对外提供的服务</h1>
            <p>在这里决定你的 Hub 对外提供哪些能力、交给哪个助手做、允许谁调用以及每日预算上限。</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary" onclick="toggleCreator(!showCreator)">\${showCreator ? "收起新建面板" : "+ 添加新服务"}</button>
            <button class="btn" onclick="syncCenterNow()">同步到联邦中心</button>
          </div>
        </div>

        \${renderCreatorPanel()}
        \${servicesHtml || '<div class="card"><p class="helper" style="margin:0;">还没有配置任何服务，点击右上角「+ 添加新服务」即可快速创建。</p></div>'}

        <div class="card">
          <h2>工作守则与参考资料</h2>
          <p class="helper">写下希望助手干活时遵守的规范、评审清单或背景说明（单份不超过 8KB，切勿放密码和私密文件）。保存后在上方任意服务卡片中勾选即可生效。</p>
          <div class="grid-2">
            <div>
              <label>守则名称（字母、数字、短横线）</label>
              <input id="kp-new-name" placeholder="例如：code-review-rules" />
              <label>守则内容</label>
              <textarea id="kp-new-content" placeholder="例如：审查代码时优先检查命令注入、SQL 拼接和敏感密钥硬编码..."></textarea>
              <div class="actions"><button class="btn btn-primary" onclick="saveKnowledge()">保存工作守则</button></div>
            </div>
            <div>
              <table>
                <thead><tr><th>名称</th><th>大小</th><th>内容预览</th><th>操作</th></tr></thead>
                <tbody>\${packsHtml || '<tr><td colspan="4" style="color:var(--muted);">暂无工作守则</td></tr>'}</tbody>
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
                <div style="font-weight:700;font-size:15px;">有一条任务等你确认：\${esc(t.serviceId)}</div>
                <div style="font-size:12px;color:var(--muted);margin-top:3px;">提交时间：\${esc(t.createdAt.replace("T", " ").slice(0, 19))} · 来源：\${esc(t.sourceLabel || t.peerAid)}</div>
              </div>
              <div class="actions" style="margin-top:0;">
                <button class="btn btn-primary" onclick="approveTask('\${esc(t.taskId)}')">同意并执行</button>
                <button class="btn btn-danger" onclick="rejectTask('\${esc(t.taskId)}')">拒绝</button>
              </div>
            </div>
          </div>\`,
        )
        .join("");

      const rowsHtml = tasks
        .map((t) => {
          const st = TASK_STATE_LABEL[t.state] || { text: t.state, cls: "b-neutral" };
          const srcCls =
            t.sourceType === "center_remote_hub"
              ? "b-owner"
              : t.sourceType === "center_same_hub"
                ? "b-ok"
                : "b-neutral";
          const sec = t.latencyMs ? (t.latencyMs / 1000).toFixed(1) + " 秒" : "-";
          const summaryText = t.output?.summary || t.errorMessage || "-";
          return \`<tr>
            <td style="white-space:nowrap;color:var(--muted);">\${esc((t.createdAt || "").replace("T", " ").slice(5, 19))}</td>
            <td><strong>\${esc(t.serviceId)}</strong></td>
            <td><span class="badge \${srcCls}">\${esc(t.sourceLabel || t.peerAid)}</span></td>
            <td><span class="badge \${st.cls}">\${esc(st.text)}</span></td>
            <td style="white-space:nowrap;">\${sec} · \${formatUsd(t.estimatedModelCostMinor || 0)}</td>
            <td>
              <div>\${esc(String(summaryText).slice(0, 140))}</div>
              \${t.receipt
                ? '<details style="margin-top:4px;padding-top:4px;"><summary>查看防伪凭证</summary><div class="mono" style="margin-top:4px;">来源标识：' +
                  esc(t.peerAid) +
                  "<br/>任务号：" +
                  esc(t.taskId) +
                  "<br/>凭证号：" +
                  esc(t.receipt.receiptId) +
                  "<br/>签名：" +
                  esc(String(t.receipt.signature || "").slice(0, 48)) +
                  "...</div></details>"
                : ""}
            </td>
          </tr>\`;
        })
        .join("");

      const auditsHtml = (state.audits || [])
        .slice(0, 20)
        .map(
          (a) => \`<tr>
            <td style="white-space:nowrap;color:var(--muted);">\${esc((a.createdAt || "").replace("T", " ").slice(5, 19))}</td>
            <td>\${esc(a.actor)}</td>
            <td>\${esc(a.entityId)}</td>
            <td>\${esc(a.prevState || "-")} → <strong>\${esc(a.nextState)}</strong></td>
            <td style="color:var(--muted);">\${esc(a.reason || "")}</td>
          </tr>\`,
        )
        .join("");

      document.getElementById("tab-tasks").innerHTML = \`
        <div class="page-head">
          <div>
            <h1>来单审批与执行记录</h1>
            <p>查看发到这台电脑的任务来源与执行状态；需要手动把关的请求会置顶提醒你处理。</p>
          </div>
          <button class="btn" onclick="refresh()">刷新列表</button>
        </div>
        \${pendingHtml}
        <div class="card">
          <h2>最近任务记录</h2>
          <table>
            <thead><tr><th>时间</th><th>服务</th><th>调用来源</th><th>状态</th><th>耗时与费用</th><th>结果摘要</th></tr></thead>
            <tbody>\${rowsHtml || '<tr><td colspan="6" style="color:var(--muted);">暂时还没有任务记录</td></tr>'}</tbody>
          </table>
          <details>
            <summary>查看最近 20 条系统操作记录</summary>
            <table style="margin-top:10px;">
              <thead><tr><th>时间</th><th>操作方</th><th>对象</th><th>变化</th><th>说明</th></tr></thead>
              <tbody>\${auditsHtml || '<tr><td colspan="5" style="color:var(--muted);">暂无记录</td></tr>'}</tbody>
            </table>
          </details>
        </div>
      \`;
    }

    function toggleCreator(open) {
      showCreator = open;
      renderServicesTab();
    }

    function switchCreatorMode(mode) {
      creatorMode = mode;
      renderServicesTab();
    }

    function pickCustomPreset(preset) {
      customPreset = preset;
      renderServicesTab();
    }

    function pickCustomTier(tier) {
      customTier = tier;
      if (tier === "L3_OWNER") {
        customVisibility = "private_trust_only";
        customAcceptMode = "auto_trusted";
        const ownerRt = (state.runtimes || []).find((r) => r.maxIsolationTier === "L3_OWNER");
        if (ownerRt) customRuntimeBinding = ownerRt.bindingId;
        customPreset = "prompt";
      } else if (tier === "L1" && customVisibility === "public_directory") {
        customVisibility = "private_trust_only";
        customAcceptMode = "auto_trusted";
      }
      renderServicesTab();
    }

    function onChangeCustomRuntime(bindingId) {
      customRuntimeBinding = bindingId;
      const rt = (state.runtimes || []).find((r) => r.bindingId === bindingId);
      if (rt) {
        customTier = rt.maxIsolationTier;
        if (customTier === "L3_OWNER") {
          customVisibility = "private_trust_only";
          customAcceptMode = "auto_trusted";
          customPreset = "prompt";
        }
      }
      renderServicesTab();
    }

    function onChangeCustomVis(vis) {
      customVisibility = vis;
      if (customTier === "L1" && vis === "federated") {
        customAcceptMode = "manual_only";
      } else {
        customAcceptMode = computeAcceptMode(vis, customAcceptMode === "manual_only");
      }
      renderServicesTab();
    }

    function onChangeCustomApproval(val) {
      customAcceptMode = computeAcceptMode(customVisibility, val === "manual");
      renderServicesTab();
    }

    function addExtraField() {
      showExtraFields = true;
      customExtraFields.push({ name: "", type: "string", required: false });
      renderServicesTab();
    }

    function removeExtraField(idx) {
      showExtraFields = true;
      customExtraFields.splice(idx, 1);
      renderServicesTab();
    }

    function previewServiceGuard(serviceId) {
      const rtId = document.getElementById("rt-" + serviceId).value;
      const tier = document.getElementById("tier-" + serviceId).value;
      const vis = document.getElementById("vis-" + serviceId).value;
      const apv = document.getElementById("apv-" + serviceId).value === "manual";
      const rt = (state.runtimes || []).find((r) => r.bindingId === rtId);
      const check = checkRuleHint(rt ? rt.maxIsolationTier : tier, tier, vis, apv);
      const box = document.getElementById("guard-" + serviceId);
      box.innerHTML = check.ok ? "" : '<div class="notice notice-err">' + esc(check.msg) + "</div>";
    }

    async function togglePauseAll(currentlyPaused) {
      try {
        await api(currentlyPaused ? "/api/identity/resume" : "/api/identity/pause", "POST");
        showToast(currentlyPaused ? "已恢复全部接单" : "已暂停全部接单");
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
        showToast("名片信息已保存");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function exportCard() {
      try {
        const res = await api("/api/profile/export", "POST");
        showToast("已导出离线名片文件：" + res.htmlPath);
      } catch (e) { showToast(e.message); }
    }

    async function registerCenter() {
      try {
        const centerUrl = document.getElementById("center-url").value.trim();
        const enrollmentToken = document.getElementById("center-token").value.trim();
        const hubName = document.getElementById("center-name").value.trim();
        showToast("正在连接公网联邦中心...");
        await api("/api/center/register", "POST", { centerUrl, enrollmentToken, hubName });
        showToast("已成功接入联邦中心并上线");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function syncCenterNow() {
      try {
        const res = await api("/api/center/sync", "POST");
        if (res.synced) {
          showToast("服务目录已同步到联邦中心（版本 v" + res.revision + "）");
        } else {
          showToast("尚未接入公网联邦中心，请先在「总览与联网」绑定。");
        }
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function enableAgent(target) {
      try {
        const tierEl = document.getElementById("agent-tier-" + target);
        const maxIsolationTier = tierEl ? tierEl.value : undefined;
        showToast("正在保存助手权限并初始化...");
        await api("/api/agent/enable", "POST", { target, maxIsolationTier });
        showToast("助手权限已生效");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function installMcp(target) {
      try {
        const res = await api("/api/agent/install-mcp", "POST", { target });
        const summary = (res.results || [])
          .map((r) => r.agent + "：" + (r.action === "skipped" ? "已跳过（未找到配置）" : "已配置完成"))
          .join("；");
        showToast("日常助手插件配置完成，重启助手会话后生效");
        const box = document.getElementById("mcp-install-result");
        if (box) {
          box.innerHTML = '<div class="notice notice-info">' + esc(summary) + "。重启对应助手会话即可在对话里使用。</div>";
        }
      } catch (e) { showToast(e.message); }
    }

    async function createFromTemplate(templateId) {
      try {
        showToast("正在创建、自测并上架服务...");
        await api("/api/service/create", "POST", { templateId, autoTestAndPublish: true });
        showCreator = false;
        showToast("服务已创建并上架，同步到联邦中心中");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function createCustomService() {
      try {
        const name = document.getElementById("new-svc-name").value.trim();
        const summary = document.getElementById("new-svc-summary").value.trim();
        const dailyTaskCap = Number(document.getElementById("new-svc-cap").value);
        const dailyModelBudgetMinor = Math.round(Number(document.getElementById("new-svc-budget").value || 0) * 100);
        const knowledgePackRefs = [...document.querySelectorAll(".new-svc-kp:checked")].map((el) => el.value);
        showToast("正在创建、自测并上架服务...");
        await api("/api/service/create", "POST", {
          name,
          summary,
          runtimeBinding: customRuntimeBinding,
          requiredIsolationTier: customTier,
          visibility: customVisibility,
          acceptMode: customAcceptMode,
          inputPreset: customPreset,
          customFields: customExtraFields.filter((f) => f.name.trim()),
          dailyTaskCap,
          dailyModelBudgetMinor,
          knowledgePackRefs,
          autoTestAndPublish: true,
        });
        showCreator = false;
        showExtraFields = false;
        customExtraFields = [];
        customDraftName = "";
        customDraftSummary = "";
        customDraftCap = "100";
        customDraftBudget = "5.00";
        showToast("自定义服务已创建并上架");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function saveServiceConfig(serviceId) {
      try {
        const vis = document.getElementById("vis-" + serviceId).value;
        const requireApproval = document.getElementById("apv-" + serviceId).value === "manual";
        const acceptMode = computeAcceptMode(vis, requireApproval);
        const knowledgePackRefs = [...document.querySelectorAll(".svc-kp-" + serviceId + ":checked")].map((el) => el.value);
        await api("/api/service/update", "POST", {
          serviceId,
          name: document.getElementById("name-" + serviceId).value,
          summary: document.getElementById("sum-" + serviceId).value,
          runtimeBinding: document.getElementById("rt-" + serviceId).value,
          requiredIsolationTier: document.getElementById("tier-" + serviceId).value,
          visibility: vis,
          acceptMode,
          dailyTaskCap: Number(document.getElementById("cap-" + serviceId).value),
          dailyModelBudgetMinor: Math.round(Number(document.getElementById("budget-" + serviceId).value || 0) * 100),
          knowledgePackRefs,
        });
        showToast("配置已保存并自动同步");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function testServiceNow(serviceId) {
      try {
        await api("/api/service/test", "POST", { serviceId });
        showToast("已完成 3 项安全与功能自测（全部通过）");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function svcAction(serviceId, action) {
      try {
        await api("/api/service/action", "POST", { serviceId, action });
        const map = { publish: "已重新发布", pause: "已暂停接单", resume: "已恢复接单", retire: "已下架服务" };
        showToast(map[action] || "操作成功");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function approveTask(taskId) {
      try {
        showToast("已同意，正在启动本机助手执行...");
        await api("/api/task/approve", "POST", { taskId });
        showToast("任务执行完成并已签发凭证");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function rejectTask(taskId) {
      try {
        await api("/api/task/reject", "POST", { taskId, reason: "rejected_in_local_web" });
        showToast("已拒绝该任务");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function saveKnowledge() {
      try {
        await api("/api/knowledge/save", "POST", {
          name: document.getElementById("kp-new-name").value,
          content: document.getElementById("kp-new-content").value,
        });
        showToast("工作守则已保存");
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    async function deleteKnowledge(name) {
      try {
        await api("/api/knowledge/delete", "POST", { name });
        showToast("已删除工作守则：" + name);
        await refresh();
      } catch (e) { showToast(e.message); }
    }

    refresh();
  </script>
</body>
</html>`;
}
