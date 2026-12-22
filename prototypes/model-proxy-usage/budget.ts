import { addUsage, emptyUsage, totalTokens, type Usage } from "./usage.ts";

export interface BudgetLimits {
  perJobUsd: number;
  perJobTokens: number;
  dailyUsd: number;
  dailyTokens: number;
}

export type BudgetTrip = "per-job-usd" | "per-job-tokens" | "daily-usd" | "daily-tokens";

export interface Spend {
  usd: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** 只要有一笔 usage 是估算的，就标 true，便于上层决定是否告警/降级。 */
  estimated: boolean;
}

export interface BudgetVerdict {
  allowed: boolean;
  tripped?: BudgetTrip;
  jobSpend: Spend;
  dailySpend: Spend;
  limits: BudgetLimits;
}

interface JobState {
  usage: Usage;
  usd: number;
  estimated: boolean;
}

function toSpend(usage: Usage, usd: number, estimated: boolean): Spend {
  return { usd, tokens: totalTokens(usage), ...usage, estimated };
}

/**
 * 内存版预算计量器：按 job（per-job）和全局（daily）双口径累计 token 与 USD。
 * 双口径缺一不可：没有价格表时 USD 为 0，但 token 上限仍能熔断。
 */
export class BudgetMeter {
  readonly limits: BudgetLimits;
  private readonly jobs = new Map<string, JobState>();
  private dailyUsage: Usage = emptyUsage();
  private dailyUsd = 0;
  private dailyEstimated = false;

  constructor(limits: BudgetLimits) {
    this.limits = limits;
  }

  /** 发起新请求前的检查：返回 429 与否只看已累计值。 */
  preflight(jobId: string): BudgetVerdict {
    return this.evaluate(jobId);
  }

  /** 记一笔增量 usage（同一 job 多次流式 update 累加）。 */
  record(jobId: string, usage: Usage, usd: number, options: { estimated?: boolean } = {}): BudgetVerdict {
    const estimated = options.estimated === true;
    const job = this.jobs.get(jobId) ?? { usage: emptyUsage(), usd: 0, estimated: false };
    job.usage = addUsage(job.usage, usage);
    job.usd += usd;
    job.estimated = job.estimated || estimated;
    this.jobs.set(jobId, job);

    this.dailyUsage = addUsage(this.dailyUsage, usage);
    this.dailyUsd += usd;
    this.dailyEstimated = this.dailyEstimated || estimated;

    return this.evaluate(jobId);
  }

  snapshot(jobId: string): { job: Spend; daily: Spend } {
    const job = this.jobs.get(jobId) ?? { usage: emptyUsage(), usd: 0, estimated: false };
    return {
      job: toSpend(job.usage, job.usd, job.estimated),
      daily: toSpend(this.dailyUsage, this.dailyUsd, this.dailyEstimated),
    };
  }

  evaluate(jobId: string): BudgetVerdict {
    const state = this.jobs.get(jobId) ?? { usage: emptyUsage(), usd: 0, estimated: false };
    const jobSpend = toSpend(state.usage, state.usd, state.estimated);
    const dailySpend = toSpend(this.dailyUsage, this.dailyUsd, this.dailyEstimated);
    const { limits } = this;
    let tripped: BudgetTrip | undefined;
    if (jobSpend.usd > limits.perJobUsd) tripped = "per-job-usd";
    else if (jobSpend.tokens > limits.perJobTokens) tripped = "per-job-tokens";
    else if (dailySpend.usd >= limits.dailyUsd) tripped = "daily-usd";
    else if (dailySpend.tokens >= limits.dailyTokens) tripped = "daily-tokens";
    return { allowed: tripped === undefined, ...(tripped ? { tripped } : {}), jobSpend, dailySpend, limits };
  }
}
