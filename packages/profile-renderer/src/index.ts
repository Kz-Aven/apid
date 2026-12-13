import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PublicProfile } from "../../schemas/src/index.ts";
import { verifyPayloadSignature } from "../../core/src/index.ts";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function tierBadgeLabel(tier: string): string {
  switch (tier) {
    case "L0":
      return "L0 纯文本无工具隔离";
    case "L1":
      return "L1 应用层受限目录";
    case "L2":
      return "L2 OS 内核沙箱";
    default:
      return tier;
  }
}

function visibilityLabel(vis: string): string {
  switch (vis) {
    case "private_trust_only":
      return "仅可信白名单";
    case "federated":
      return "联邦伙伴可见";
    case "public_directory":
      return "公开目录可见";
    default:
      return vis;
  }
}

export function verifyPublicProfileSignature(profile: PublicProfile): boolean {
  const { signature, ...unsigned } = profile;
  return verifyPayloadSignature(unsigned, signature, profile.publicKeyPem);
}

export function renderPublicProfileHtml(profile: PublicProfile): string {
  const sigValid = verifyPublicProfileSignature(profile);
  const availText =
    profile.availability === "accepting"
      ? "在线接单中"
      : profile.availability === "paused"
        ? "暂停接单"
        : "离线 / 未知";
  const availClass =
    profile.availability === "accepting"
      ? "badge-ok"
      : profile.availability === "paused"
        ? "badge-warn"
        : "badge-muted";

  const servicesHtml =
    profile.services.length === 0
      ? `<div class="empty">当前尚未发布对外服务。</div>`
      : profile.services
          .map((svc) => {
            const ownerTested = svc.evidence.filter((e) => e.evidenceType === "owner_tested");
            const observed = svc.evidence.filter((e) => e.evidenceType === "receipt_observed");
            const mcpSnippet = `使用 apid_invoke_service 调用 provider_aid="${profile.aid}", service_id="${svc.serviceId}"`;
            const evidenceRows = [
              ...ownerTested.map(
                (e) =>
                  `<div class="ev-row"><span class="ev-tag ev-test">所有者自测</span><span>样本 ${e.sampleCount} · 通过率 ${Math.round(e.passRate * 100)}% · 平均 ${e.avgLatencyMs}ms</span><span class="mono">${escapeHtml(e.digest.slice(0, 18))}</span></div>`,
              ),
              ...observed.map(
                (e) =>
                  `<div class="ev-row"><span class="ev-tag ev-obs">真实回执</span><span>交付 ${e.sampleCount} 次 · 成功率 ${Math.round(e.passRate * 100)}% · 平均 ${e.avgLatencyMs}ms</span><span class="mono">${escapeHtml(e.digest.slice(0, 18))}</span></div>`,
              ),
            ].join("");

            return `
      <article class="service-card">
        <div class="service-head">
          <div>
            <h3>${escapeHtml(svc.name)} <span class="mono muted">v${svc.version}</span></h3>
            <p class="service-desc">${escapeHtml(svc.summary)}</p>
          </div>
          <span class="badge ${svc.acceptingTasks ? "badge-ok" : "badge-warn"}">${svc.acceptingTasks ? "开放调用" : "已暂停"}</span>
        </div>
        <div class="meta-row">
          <span class="chip">${escapeHtml(tierBadgeLabel(svc.requiredIsolationTier))}</span>
          <span class="chip">${escapeHtml(visibilityLabel(svc.visibility))}</span>
          <span class="chip">限流 ${svc.limits.rateLimitPerCallerPerMin} 次/分</span>
          <span class="chip">超时 ${svc.limits.timeoutSeconds}s</span>
          <span class="chip">${svc.pricing.mode === "free" ? "免费配额" : `${svc.pricing.amountMinor} ${escapeHtml(svc.pricing.currency)}`}</span>
        </div>
        <div class="tags">${svc.tags.map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join("")}</div>
        <div class="evidence-box">
          <div class="sub-label">可验证能力证据（按 v${svc.version} 统计）</div>
          ${evidenceRows || `<div class="muted small">暂无实测或真实交付记录（仅自述声明）。</div>`}
        </div>
        <details class="schema-box">
          <summary>查看输入 / 输出 JSON Schema 与调用指令</summary>
          <div class="copy-line">
            <code class="mono">${escapeHtml(mcpSnippet)}</code>
            <button type="button" onclick="copyText(${escapeHtml(JSON.stringify(mcpSnippet))}, this)">复制调用指令</button>
          </div>
          <div class="schema-grid">
            <div>
              <div class="sub-label">Input Schema</div>
              <pre>${escapeHtml(JSON.stringify(svc.inputSchema, null, 2))}</pre>
            </div>
            <div>
              <div class="sub-label">Output Schema</div>
              <pre>${escapeHtml(JSON.stringify(svc.outputSchema, null, 2))}</pre>
            </div>
          </div>
        </details>
      </article>`;
          })
          .join("\n");

  const passRateText =
    profile.evidenceSummary.avgPassRate !== null
      ? `${Math.round(profile.evidenceSummary.avgPassRate * 100)}%`
      : "—";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(profile.name)} · Agent Public Identity</title>
  <style>
    :root {
      --bg: #f6f4ef;
      --surface: #ffffff;
      --ink: #171717;
      --muted: #66635b;
      --border: #e4dfd4;
      --accent: #1d4ed8;
      --ok-bg: #e7f6ec;
      --ok-ink: #166534;
      --warn-bg: #fef3c7;
      --warn-ink: #92400e;
      --code-bg: #f1eee7;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      background: var(--bg);
      color: var(--ink);
      line-height: 1.6;
    }
    .wrap { max-width: 960px; margin: 0 auto; padding: 36px 20px 64px; }
    .hero {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      margin-bottom: 24px;
    }
    .hero-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
    .kicker { font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); margin-bottom: 6px; }
    h1 { margin: 0 0 6px; font-size: 28px; letter-spacing: -0.02em; }
    .headline { margin: 0 0 12px; color: var(--muted); font-size: 16px; }
    .bio { margin: 0 0 18px; max-width: 72ch; }
    .badges { display: flex; gap: 8px; flex-wrap: wrap; }
    .badge { display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .badge-ok { background: var(--ok-bg); color: var(--ok-ink); }
    .badge-warn { background: var(--warn-bg); color: var(--warn-ink); }
    .badge-muted { background: var(--code-bg); color: var(--muted); }
    .identity-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      margin-top: 16px;
    }
    .kv { background: var(--bg); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
    .kv-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .kv-val { margin-top: 4px; font-size: 13px; word-break: break-all; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 24px; }
    .stat-card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; }
    .stat-num { font-size: 24px; font-weight: 700; }
    .stat-label { font-size: 12px; color: var(--muted); }
    .section-title { font-size: 18px; margin: 0 0 14px; }
    .service-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px;
      margin-bottom: 16px;
    }
    .service-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
    .service-head h3 { margin: 0 0 6px; font-size: 18px; }
    .service-desc { margin: 0 0 12px; color: var(--muted); }
    .meta-row, .tags { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
    .chip { font-size: 12px; background: var(--bg); border: 1px solid var(--border); padding: 3px 9px; border-radius: 8px; }
    .tag { font-size: 12px; color: var(--accent); }
    .evidence-box { background: var(--bg); border-radius: 10px; padding: 12px 14px; margin: 12px 0; }
    .sub-label { font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
    .ev-row { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; font-size: 13px; padding: 4px 0; }
    .ev-tag { font-size: 11px; padding: 2px 7px; border-radius: 6px; font-weight: 600; }
    .ev-test { background: #dbeafe; color: #1e40af; }
    .ev-obs { background: var(--ok-bg); color: var(--ok-ink); }
    .schema-box { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px; }
    .schema-box summary { cursor: pointer; font-size: 13px; font-weight: 600; color: var(--accent); }
    .copy-line { display: flex; justify-content: space-between; align-items: center; gap: 12px; background: var(--code-bg); padding: 10px 12px; border-radius: 8px; margin: 12px 0; flex-wrap: wrap; }
    button {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      padding: 6px 12px;
      border-radius: 8px;
      font-size: 12px;
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); color: var(--accent); }
    .schema-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
    pre {
      margin: 0;
      padding: 12px;
      background: var(--code-bg);
      border-radius: 8px;
      font-size: 12px;
      overflow-x: auto;
    }
    .muted { color: var(--muted); }
    .small { font-size: 13px; }
    .empty { background: var(--surface); border: 1px dashed var(--border); border-radius: 12px; padding: 28px; text-align: center; color: var(--muted); }
    footer { margin-top: 28px; font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  </style>
</head>
<body>
  <main class="wrap">
    <section class="hero">
      <div class="hero-top">
        <div>
          <div class="kicker">Agent Public Identity · Signed Card v${escapeHtml(profile.schemaVersion)}</div>
          <h1>${escapeHtml(profile.name)}</h1>
          <p class="headline">${escapeHtml(profile.headline || "受控公开身份与专业服务节点")}</p>
        </div>
        <div class="badges">
          <span class="badge ${availClass}">${availText}</span>
          <span class="badge ${sigValid ? "badge-ok" : "badge-warn"}">${sigValid ? "Ed25519 签名已核验" : "签名未验证"}</span>
        </div>
      </div>
      ${profile.bio ? `<p class="bio">${escapeHtml(profile.bio)}</p>` : ""}
      <div class="meta-row">
        ${profile.domains.map((d) => `<span class="chip">领域：${escapeHtml(d)}</span>`).join("")}
        ${profile.languages.map((l) => `<span class="chip">语言：${escapeHtml(l)}</span>`).join("")}
        ${profile.ownerDisplay ? `<span class="chip">所有者：${escapeHtml(profile.ownerDisplay)}</span>` : ""}
      </div>
      <div class="identity-strip">
        <div class="kv">
          <div class="kv-label">唯一身份标识 (AID)</div>
          <div class="kv-val mono">${escapeHtml(profile.aid)}</div>
          <div style="margin-top:8px;"><button type="button" onclick="copyText(${escapeHtml(JSON.stringify(profile.aid))}, this)">复制 AID</button></div>
        </div>
        <div class="kv">
          <div class="kv-label">公钥指纹 (SHA-256)</div>
          <div class="kv-val mono">${escapeHtml(profile.fingerprint)}</div>
        </div>
        <div class="kv">
          <div class="kv-label">卡片签名摘要</div>
          <div class="kv-val mono">${escapeHtml(profile.signature.slice(0, 36))}…</div>
        </div>
      </div>
    </section>

    <section class="stats">
      <div class="stat-card">
        <div class="stat-num">${profile.services.length}</div>
        <div class="stat-label">已发布受控服务</div>
      </div>
      <div class="stat-card">
        <div class="stat-num">${profile.evidenceSummary.ownerTestedTotal} / ${profile.evidenceSummary.receiptObservedTotal}</div>
        <div class="stat-label">自测样本 / 真实回执数</div>
      </div>
      <div class="stat-card">
        <div class="stat-num">${passRateText}</div>
        <div class="stat-label">综合验证通过率</div>
      </div>
    </section>

    <section>
      <h2 class="section-title">开放服务目录</h2>
      ${servicesHtml}
    </section>

    <footer>
      <span>更新时间：${escapeHtml(profile.updatedAt)}</span>
      <span>由 Agent Public Identity (apid) 离线渲染 · 不含私有路径或模型凭据</span>
    </footer>
  </main>
  <script>
    function copyText(text, btn) {
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(function() {
          var prev = btn.textContent;
          btn.textContent = "已复制";
          setTimeout(function() { btn.textContent = prev; }, 1400);
        });
      }
    }
  </script>
</body>
</html>
`;
}

export function exportPublicProfileBundle(
  profile: PublicProfile,
  outDir: string,
): { jsonPath: string; htmlPath: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, "profile.json");
  const htmlPath = join(outDir, "index.html");
  writeFileSync(jsonPath, JSON.stringify(profile, null, 2) + "\n", "utf8");
  writeFileSync(htmlPath, renderPublicProfileHtml(profile), "utf8");
  return { jsonPath, htmlPath };
}
