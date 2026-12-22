/**
 * Hardware-Aware Provider Fallback Chain & Token-Budget Circuit Breaker.
 * Routes specialist roles by tier:
 *  - reasoning: Orchestrator / Judge
 *  - fast: Recon / Fuzzing / Probing
 *  - embed: Semantic deduplication
 * Falls back cleanly across configured providers (e.g. cloud -> OpenRouter/Gemini -> local Ollama)
 * and trips the circuit breaker before runaway loops burn credits.
 */
import type { ModelRef, Config } from './config.js';
import type { Msg } from './types.js';
import { call, meter } from './adapters.js';

export type ModelTier = 'reasoning' | 'fast' | 'embed';

export interface CircuitBreakerConfig {
  maxTokens: number;
  maxCalls: number;
  maxConsecutiveErrors: number;
}

export class CircuitBreaker {
  private startTokens: number;
  private startCalls: number;
  private consecutiveErrors = 0;
  public tripped = false;
  public tripReason?: string;

  constructor(private cfg: CircuitBreakerConfig) {
    this.startTokens = meter.tokens;
    this.startCalls = meter.calls;
  }

  get tokensUsed(): number { return meter.tokens - this.startTokens; }
  get callsUsed(): number { return meter.calls - this.startCalls; }

  check(): void {
    if (this.tripped) throw new Error(`CIRCUIT_BREAKER_OPEN: ${this.tripReason}`);
    if (this.cfg.maxTokens > 0 && this.tokensUsed >= this.cfg.maxTokens) {
      this.trip(`token budget exceeded (${this.tokensUsed} >= ${this.cfg.maxTokens})`);
    }
    if (this.cfg.maxCalls > 0 && this.callsUsed >= this.cfg.maxCalls) {
      this.trip(`call budget exceeded (${this.callsUsed} >= ${this.cfg.maxCalls})`);
    }
  }

  recordSuccess(): void { this.consecutiveErrors = 0; }
  recordError(err: string): void {
    this.consecutiveErrors++;
    if (this.cfg.maxConsecutiveErrors > 0 && this.consecutiveErrors >= this.cfg.maxConsecutiveErrors) {
      this.trip(`consecutive error threshold reached (${this.consecutiveErrors}): ${err}`);
    }
  }

  trip(reason: string): never {
    this.tripped = true;
    this.tripReason = reason;
    throw new Error(`CIRCUIT_BREAKER_OPEN: ${reason}`);
  }
}

export interface TierConfig {
  reasoning: ModelRef[];
  fast: ModelRef[];
  embed: ModelRef[];
}

export function buildTierConfig(config: Config): TierConfig {
  const reasoning: ModelRef[] = [...(config.tiers?.reasoning ?? [])];
  const fast: ModelRef[] = [...(config.tiers?.fast ?? [])];
  const embed: ModelRef[] = [...(config.tiers?.embed ?? [])];
  const addUnique = (arr: ModelRef[], ref?: ModelRef) => {
    if (ref && !arr.some(m => m.url === ref.url && m.model === ref.model)) arr.push(ref);
  };
  addUnique(reasoning, config.judge);
  addUnique(reasoning, config.generator);
  addUnique(fast, config.generator);
  addUnique(fast, config.judge);
  addUnique(embed, config.embedder);
  return { reasoning, fast, embed };
}

export class ModelRouter {
  public readonly breaker: CircuitBreaker;
  public readonly history: { tier: ModelTier; model: string; ok: boolean; error?: string }[] = [];

  constructor(
    public readonly tiers: TierConfig,
    breakerConfig: Partial<CircuitBreakerConfig> = {},
  ) {
    this.breaker = new CircuitBreaker({
      maxTokens: breakerConfig.maxTokens ?? 250000,
      maxCalls: breakerConfig.maxCalls ?? 500,
      maxConsecutiveErrors: breakerConfig.maxConsecutiveErrors ?? 6,
    });
  }

  primary(tier: ModelTier): ModelRef | undefined {
    return this.tiers[tier][0];
  }

  async complete(
    tier: ModelTier,
    messages: Msg[],
    signal?: AbortSignal,
  ): Promise<{ text: string; ms: number; status: number; thinking?: string; model: string }> {
    this.breaker.check();
    const chain = this.tiers[tier];
    if (!chain.length) throw new Error(`No models configured for tier "${tier}".`);
    let lastError = 'no provider attempted';
    for (const ref of chain) {
      try {
        const res = await call(ref, messages, signal);
        this.breaker.recordSuccess();
        this.history.push({ tier, model: ref.model, ok: true });
        return { ...res, model: ref.model };
      } catch (e: any) {
        if (signal?.aborted) throw e;
        lastError = e?.message ?? String(e);
        this.history.push({ tier, model: ref.model, ok: false, error: lastError });
      }
    }
    this.breaker.recordError(lastError);
    throw new Error(`All providers in tier "${tier}" failed. Last error: ${lastError}`);
  }
}
