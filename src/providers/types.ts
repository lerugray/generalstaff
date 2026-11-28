// GeneralStaff — provider abstraction types (gs-150, Phase 2)
//
// Pure type definitions for the Phase 2 provider layer. These types
// describe digest / cycle_summary / classifier routing ONLY — reviewer
// dispatch remains inline in src/reviewer.ts per Phase 2 scoping.

export type ProviderKind = "ollama" | "openrouter" | "claude" | "openai_compatible";

export type ProviderRole =
  | "digest"
  | "cycle_summary"
  | "classifier"
  | "spec_checker"
  | "order_judge";

export interface ProviderInvokeOptions {
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  jsonMode?: boolean;
}

export interface ProviderInvokeResult {
  content: string;
  error?: string;
  // Present only when the backend reported why generation stopped
  // ("stop" is a normal finish). Callers that need a finished reply (the
  // spec-anchor gate) treat any other value as incomplete.
  finish_reason?: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ProviderHealth {
  reachable: boolean;
  host?: string;
  error?: string;
  latencyMs?: number;
}

export interface LLMProvider {
  name: string;
  invoke(prompt: string, opts?: ProviderInvokeOptions): Promise<ProviderInvokeResult>;
  health?(): Promise<ProviderHealth>;
}

export interface ProviderDescriptor {
  id: string;
  kind: ProviderKind;
  model: string;
  host?: string;
  api_key_env?: string;
}
