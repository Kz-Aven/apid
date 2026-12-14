import {
  ApidError,
  ERROR_CODES,
  type AcceptMode,
  type IsolationTier,
  type TraceHeader,
  type VisibilityScope,
} from "../../schemas/src/index.ts";

const TIER_RANK: Record<IsolationTier, number> = {
  L0: 0,
  L1: 1,
  L2: 2,
  L3_OWNER: 3,
};

/**
 * Trust x Isolation 强制发布门禁矩阵（v0.3 第 6.2 节）
 *
 * - L0（纯文本无工具）：可向 private / federated / public 开放自动接单（需配限流与日预算）
 * - L1（应用层只读目录）：
 *   - private_trust_only: 允许自动接单
 *   - federated: 仅允许 manual_only
 *   - public_directory: 硬阻断发布
 * - L2（OS 沙箱 / 容器）：可向 private / federated / public 开放
 */
export function assertIsolationPublishGate(params: {
  runtimeActualTier: IsolationTier;
  serviceRequiredTier: IsolationTier;
  visibility: VisibilityScope;
  acceptMode: AcceptMode;
}): void {
  const { runtimeActualTier, serviceRequiredTier, visibility, acceptMode } = params;

  // 1) 权限与助手解耦：检查该助手被赋予的最高权限上限是否覆盖服务所需权限
  if (TIER_RANK[runtimeActualTier] < TIER_RANK[serviceRequiredTier]) {
    throw new ApidError(
      ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
      `该服务需要 ${serviceRequiredTier} 权限，但所选助手当前仅被授予 ${runtimeActualTier} 权限上限；请先在「本机助手」页面提升该助手的权限等级。`,
      403,
      { runtimeActualTier, serviceRequiredTier, visibility, acceptMode },
    );
  }

  // 2) 服务级安全门禁（与具体选用哪个助手解耦，统一按服务声明权限强制校验）：
  // L3_OWNER（整机全权模式）：严禁对外联邦或公开目录开放
  if (serviceRequiredTier === "L3_OWNER") {
    if (visibility !== "private_trust_only") {
      throw new ApidError(
        ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
        "L3_OWNER（整机全权）服务仅允许 visibility=private_trust_only，严禁发布到 federated 或 public_directory。",
        403,
        { runtimeActualTier, serviceRequiredTier, visibility, acceptMode },
      );
    }
    if (acceptMode !== "auto_trusted" && acceptMode !== "manual_only") {
      throw new ApidError(
        ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
        "L3_OWNER（整机全权）服务仅允许 auto_trusted（同机主/白名单）或 manual_only 接单模式。",
        403,
        { runtimeActualTier, serviceRequiredTier, visibility, acceptMode },
      );
    }
    return;
  }

  // 有效安全等级：L0（无工具）与 L2（OS 沙箱）对公开/联邦更安全；L1（应用层目录只读）风险最高
  const effectiveTier = serviceRequiredTier;
  if (effectiveTier === "L1") {
    if (visibility === "public_directory") {
      throw new ApidError(
        ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
        "L1（应用层只读目录）服务禁止发布到 public_directory，请降级为 L0 纯文本模式或升级到 L2 OS 沙箱。",
        403,
        { effectiveTier, visibility, acceptMode },
      );
    }
    if (visibility === "federated" && acceptMode !== "manual_only") {
      throw new ApidError(
        ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
        "L1（应用层只读目录）服务面向 federated 联邦网络时仅允许 manual_only 人工确认接单。",
        403,
        { effectiveTier, visibility, acceptMode },
      );
    }
  }
}

export function isTierAtLeast(actual: IsolationTier, required: IsolationTier): boolean {
  return TIER_RANK[actual] >= TIER_RANK[required];
}

export function assertNoDelegationLoop(
  selfAid: string,
  traceHeader: TraceHeader,
  maxAllowedHops: number,
): void {
  if (!traceHeader || !traceHeader.traceId) {
    throw new ApidError(
      ERROR_CODES.ERR_DELEGATION_LOOP,
      "缺少合法的 trace_header.traceId。",
      400,
    );
  }
  const effectiveMax = Math.min(traceHeader.maxHops, maxAllowedHops);
  if (traceHeader.hopCount >= effectiveMax) {
    throw new ApidError(
      ERROR_CODES.ERR_DELEGATION_LOOP,
      `委派跳数超限（hopCount=${traceHeader.hopCount} >= maxHops=${effectiveMax}）。`,
      409,
      { hopCount: traceHeader.hopCount, maxHops: effectiveMax },
    );
  }
  if (traceHeader.callerChain.includes(selfAid)) {
    throw new ApidError(
      ERROR_CODES.ERR_DELEGATION_LOOP,
      `检测到循环委派：本机身份 ${selfAid} 已存在于 callerChain 中。`,
      409,
      { selfAid, callerChain: traceHeader.callerChain },
    );
  }
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  checkAndRecord(key: string, limitPerMinute: number, nowMs = Date.now()): void {
    const windowStart = nowMs - 60_000;
    const timestamps = (this.hits.get(key) ?? []).filter((t) => t > windowStart);
    if (timestamps.length >= limitPerMinute) {
      throw new ApidError(
        ERROR_CODES.ERR_RATE_LIMITED,
        `调用频率超限（每分钟最多 ${limitPerMinute} 次）。`,
        429,
        { key, limitPerMinute },
      );
    }
    timestamps.push(nowMs);
    this.hits.set(key, timestamps);
  }
}

export function redactSensitiveValue(value: unknown, patterns: string[]): unknown {
  if (patterns.length === 0) return value;
  const regexes = patterns.map((p) => new RegExp(p, "g"));

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      let out = node;
      for (const re of regexes) {
        out = out.replace(re, "[REDACTED]");
      }
      return out;
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node !== null && typeof node === "object") {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        result[k] = walk(v);
      }
      return result;
    }
    return node;
  };

  return walk(value);
}
