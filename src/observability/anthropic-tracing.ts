import { traceable } from "langsmith/traceable";
import { RunTree } from "langsmith/run_trees";
function isLangSmithTracingEnabled(): boolean {
  const tracingEnabled =
    process.env.LANGSMITH_TRACING_V2 ?? process.env.LANGCHAIN_TRACING_V2;
  return tracingEnabled === "true" && Boolean(
    process.env.LANGSMITH_API_KEY ?? process.env.LANGCHAIN_API_KEY,
  );
}
import { getCurrentRunTree } from "langsmith/traceable";
import type Anthropic from "@anthropic-ai/sdk";
import { withRetry } from "../lib/retry.js";
import { logger } from "../lib/logger.js";
import { BadOutputError, classifyError, type ClassifiedError } from "../lib/errors/classify.js";
import { sanitizeForTrace } from "./sanitize.js";
import {
  getPipelineContext,
  recordAnthropicUsage,
  setPipelineRootRunTree,
  type PipelineAgentName,
} from "./pipeline-context.js";

export interface AnthropicTraceOptions {
  agent_name: PipelineAgentName;
  operation_name: string;
  model_name: string;
  issue_id?: string | null;
  retry_attempt?: number;
  counts_toward_totals?: boolean;
}

export interface SdkUsageResult {
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      costUSD?: number;
    }
  >;
  num_turns?: number;
  duration_ms?: number;
}

function buildTraceMetadata(options: AnthropicTraceOptions): Record<string, unknown> {
  const ctx = getPipelineContext();
  return {
    agent_name: options.agent_name,
    operation_name: options.operation_name,
    model_name: options.model_name,
    ls_model_name: options.model_name,
    ls_provider: "anthropic",
    provider: "anthropic",
    pipeline_run_id: ctx?.pipeline_run_id,
    cycle_number: ctx?.cycle_number,
    issue_id: options.issue_id ?? undefined,
    retry_attempt: options.retry_attempt,
  };
}

export function extractSdkTokenUsage(result: SdkUsageResult, fallbackModel: string): {
  model_name: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
} {
  const usage = result.usage;
  const modelNames = Object.keys(result.modelUsage ?? {});
  const model_name = modelNames[0] ?? fallbackModel;
  const cache_read_tokens = usage?.cache_read_input_tokens ?? 0;
  const cache_creation_tokens = usage?.cache_creation_input_tokens ?? 0;
  const input_tokens = (usage?.input_tokens ?? 0) + cache_read_tokens + cache_creation_tokens;
  const output_tokens = usage?.output_tokens ?? 0;
  const total_tokens = input_tokens + output_tokens;
  return { model_name, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_creation_tokens };
}

function attachRunUsage(
  runTree: RunTree,
  modelName: string,
  inputTokens: number,
  outputTokens: number,
  status: "success" | "error",
  cacheTokens?: { cache_read_tokens: number; cache_creation_tokens: number },
): void {
  const totalTokens = inputTokens + outputTokens;
  (runTree as RunTree & { prompt_tokens?: number }).prompt_tokens = inputTokens;
  (runTree as RunTree & { completion_tokens?: number }).completion_tokens = outputTokens;
  (runTree as RunTree & { total_tokens?: number }).total_tokens = totalTokens;

  runTree.extra = {
    ...runTree.extra,
    metadata: {
      ...(runTree.extra?.metadata as Record<string, unknown> ?? {}),
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      cache_read_input_tokens: cacheTokens?.cache_read_tokens ?? 0,
      cache_creation_input_tokens: cacheTokens?.cache_creation_tokens ?? 0,
      uncached_input_tokens: inputTokens - (cacheTokens?.cache_read_tokens ?? 0) - (cacheTokens?.cache_creation_tokens ?? 0),
      completion_status: status,
      ls_model_name: modelName,
      ls_provider: "anthropic",
    },
  };
}

async function postAnthropicRun(
  runTree: RunTree | null,
  options: AnthropicTraceOptions,
  params: {
    inputs: Record<string, unknown>;
    outputs?: Record<string, unknown>;
    error?: string;
    modelName: string;
    inputTokens: number;
    outputTokens: number;
    status: "success" | "error";
    cacheTokens?: { cache_read_tokens: number; cache_creation_tokens: number };
  },
): Promise<void> {
  if (!runTree) return;

  runTree.inputs = sanitizeForTrace(params.inputs) as Record<string, unknown>;
  if (params.error) {
    await runTree.end(undefined, params.error);
  } else {
    runTree.outputs = sanitizeForTrace({
      ...params.outputs,
      input_tokens: params.inputTokens,
      output_tokens: params.outputTokens,
      total_tokens: params.inputTokens + params.outputTokens,
      cache_read_input_tokens: params.cacheTokens?.cache_read_tokens ?? 0,
      cache_creation_input_tokens: params.cacheTokens?.cache_creation_tokens ?? 0,
      completion_status: params.status,
    }) as Record<string, unknown>;
    attachRunUsage(
      runTree,
      params.modelName,
      params.inputTokens,
      params.outputTokens,
      params.status,
      params.cacheTokens,
    );
    await runTree.end(runTree.outputs);
  }

  try {
    await runTree.postRun();
  } catch {
    // tracing must not break the pipeline
  }

  if (options.counts_toward_totals !== false) {
    recordAnthropicUsage({
      agent_name: options.agent_name,
      operation_name: options.operation_name,
      model_name: params.modelName,
      input_tokens: params.inputTokens,
      output_tokens: params.outputTokens,
      total_tokens: params.inputTokens + params.outputTokens,
      status: params.status,
      retry_attempt: options.retry_attempt,
      counts_toward_totals: true,
    });
  }
}

function createAnthropicChildRun(options: AnthropicTraceOptions, inputs: Record<string, unknown>): RunTree | null {
  if (!isLangSmithTracingEnabled()) return null;

  try {
    const parent = getCurrentRunTree();
    const name = `anthropic.${options.agent_name}.${options.operation_name}`;
    const metadata = buildTraceMetadata(options);
    const sanitizedInputs = sanitizeForTrace(inputs) as Record<string, unknown>;

    if (parent) {
      return parent.createChild({
        name,
        run_type: "llm",
        inputs: sanitizedInputs,
        extra: { metadata },
      });
    }

    return new RunTree({
      name,
      run_type: "llm",
      inputs: sanitizedInputs,
      extra: { metadata },
    });
  } catch {
    return null;
  }
}

interface ClaudeStep {
  finish(r: {
    status: "success" | "failed" | "retried";
    error?: ClassifiedError;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
  }): Promise<void>;
}

const NOOP_CLAUDE_STEP: ClaudeStep = { finish: async () => {} };

/**
 * Opens a child cycle_steps row for one Claude call attempt. The cycle id is the
 * pipeline run id from the pipeline context; with no context, tracking is skipped.
 * Never throws.
 */
async function beginClaudeStep(options: AnthropicTraceOptions, attempt: number): Promise<ClaudeStep> {
  try {
    const cycleId = getPipelineContext()?.pipeline_run_id;
    if (!cycleId) return NOOP_CLAUDE_STEP;
    const { startStep, agentForPipelineAgent } = await import("../orchestrator/step-tracking.js");
    const handle = await startStep({
      cycleId,
      agent: agentForPipelineAgent(options.agent_name),
      node: options.operation_name,
      attempt,
    });
    return {
      finish: async (r) => {
        try {
          await handle.finish({ model: options.model_name, ...r });
        } catch {
          // step tracking must not break the pipeline
        }
      },
    };
  } catch {
    return NOOP_CLAUDE_STEP;
  }
}

function envInt(name: string, def: number): number {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

/** Per-request timeout (CLAUDE_REQUEST_TIMEOUT_MS, default 120000). */
function requestTimeoutMs(): number {
  return envInt("CLAUDE_REQUEST_TIMEOUT_MS", 120_000);
}

/** Total attempts for a messages.create call (CLAUDE_MAX_RETRIES, default 4). */
function maxAttempts(): number {
  return envInt("CLAUDE_MAX_RETRIES", 4);
}

/** Throws BadOutputError when the response is truncated or has no text. Never includes content. */
function assertUsableResponse(response: Anthropic.Message): void {
  if (response.stop_reason === "max_tokens") {
    throw new BadOutputError("Claude response truncated (stop_reason=max_tokens)");
  }
  const hasText = (response.content ?? []).some(
    (b) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
  );
  if (!hasText) throw new BadOutputError("Claude response had no text content");
}

/**
 * Wrap a direct @anthropic-ai/sdk messages.create call with LangSmith tracing,
 * classified retries (SDK retries are disabled; ours is the only layer), a request
 * timeout, and output validation.
 */
export async function traceAnthropicMessagesCreate<T extends Anthropic.Message>(
  options: AnthropicTraceOptions,
  traceInputs: Record<string, unknown>,
  call: (client: Anthropic) => Promise<T>,
): Promise<T> {
  const runTree = createAnthropicChildRun(options, traceInputs);
  try {
    const client = new (await import("@anthropic-ai/sdk")).default({
      timeout: requestTimeoutMs(),
      maxRetries: 0,
    });
    const attemptsAllowed = maxAttempts();
    let callAttempt = 0;
    const response = await withRetry(
      async () => {
        const attemptNo = ++callAttempt;
        const step = await beginClaudeStep(options, attemptNo);
        try {
          const r = await call(client);
          assertUsableResponse(r);
          const usage = r.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
          await step.finish({
            status: "success",
            model: r.model || options.model_name,
            inputTokens: (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0),
            outputTokens: usage?.output_tokens ?? 0,
          });
          return r;
        } catch (err) {
          const classified = classifyError(err);
          await step.finish({
            status: attemptNo < attemptsAllowed && classified.retryable ? "retried" : "failed",
            error: classified,
          });
          throw err;
        }
      },
      {
        retries: attemptsAllowed,
        delayMs: 1000,
        backoff: "exponential",
        label: `claude ${options.agent_name}.${options.operation_name}`,
        onRetry: ({ attempt, waitMs, classified }) =>
          logger.warn(
            "claude",
            `retry requestId=${classified.requestId ?? "n/a"} kind=${classified.kind} attempt=${attempt} model=${options.model_name} waitMs=${waitMs}`,
          ),
      },
    );
    const cache_read_tokens = (response.usage as { cache_read_input_tokens?: number }).cache_read_input_tokens ?? 0;
    const cache_creation_tokens = (response.usage as { cache_creation_input_tokens?: number }).cache_creation_input_tokens ?? 0;
    const inputTokens = response.usage.input_tokens + cache_read_tokens + cache_creation_tokens;
    const outputTokens = response.usage.output_tokens;

    await postAnthropicRun(runTree, options, {
      inputs: traceInputs,
      outputs: {
        response: sanitizeForTrace(
          response.content[0]?.type === "text" ? response.content[0].text : response.content,
        ),
        model: response.model,
      },
      modelName: response.model || options.model_name,
      inputTokens,
      outputTokens,
      status: "success",
      cacheTokens: { cache_read_tokens, cache_creation_tokens },
    });
    return response;
  } catch (err) {
    await postAnthropicRun(runTree, options, {
      inputs: traceInputs,
      error: (err as Error).message,
      modelName: options.model_name,
      inputTokens: 0,
      outputTokens: 0,
      status: "error",
    });
    throw err;
  }
}

export interface AgentSdkQueryOptions {
  agent_name: PipelineAgentName;
  operation_name: string;
  model_name: string;
  issue_id?: string | null;
  inputs: Record<string, unknown>;
  prompt: string;
  sdkOptions: Record<string, unknown>;
  max_retries?: number;
  onAssistantMessage?: (message: unknown) => void;
}

/** Wrap a Claude Agent SDK query() call with LangSmith tracing and optional retries. */
export async function traceAnthropicAgentSdkQuery(opts: AgentSdkQueryOptions): Promise<void> {
  const maxRetries = opts.max_retries ?? 3;

  let lastErr: Error | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const isFinalAttempt = attempt >= maxRetries;
    const runTree = createAnthropicChildRun(
      {
        agent_name: opts.agent_name,
        operation_name: opts.operation_name,
        model_name: opts.model_name,
        issue_id: opts.issue_id,
        retry_attempt: attempt,
        counts_toward_totals: false,
      },
      {
        ...opts.inputs,
        prompt_summary: "(SDK agent session)",
        model: opts.model_name,
        retry_attempt: attempt,
      },
    );

    const step = await beginClaudeStep(
      { agent_name: opts.agent_name, operation_name: opts.operation_name, model_name: opts.model_name },
      attempt + 1,
    );
    try {
      const { query } = await import("@anthropic-ai/claude-agent-sdk");
      let sdkResult: SdkUsageResult | null = null;

      for await (const message of query({
        prompt: opts.prompt,
        options: opts.sdkOptions,
      } as any)) {
        if ((message as any).type === "assistant") {
          opts.onAssistantMessage?.((message as any).message?.content ?? message);
        }
        if ((message as any).type === "result") {
          sdkResult = message as SdkUsageResult;
        }
      }

      const traceOptions: AnthropicTraceOptions = {
        agent_name: opts.agent_name,
        operation_name: opts.operation_name,
        model_name: opts.model_name,
        issue_id: opts.issue_id,
        retry_attempt: attempt,
        counts_toward_totals: true,
      };

      if (sdkResult?.usage) {
        const usage = extractSdkTokenUsage(sdkResult, opts.model_name);
        await step.finish({
          status: "success",
          model: usage.model_name,
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
        });
        await postAnthropicRun(runTree, traceOptions, {
          inputs: opts.inputs,
          outputs: {
            num_turns: sdkResult.num_turns,
            duration_ms: sdkResult.duration_ms,
            model_breakdown: sdkResult.modelUsage,
            total_cost_usd: sdkResult.total_cost_usd,
          },
          modelName: usage.model_name,
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          status: "success",
          cacheTokens: {
            cache_read_tokens: usage.cache_read_tokens,
            cache_creation_tokens: usage.cache_creation_tokens,
          },
        });
      } else {
        await step.finish({ status: "success", model: opts.model_name, inputTokens: 0, outputTokens: 0 });
        await postAnthropicRun(runTree, traceOptions, {
          inputs: opts.inputs,
          outputs: { note: "SDK session completed without usage metadata" },
          modelName: opts.model_name,
          inputTokens: 0,
          outputTokens: 0,
          status: "success",
        });
      }
      return;
    } catch (err) {
      lastErr = err as Error;
      const traceOptions: AnthropicTraceOptions = {
        agent_name: opts.agent_name,
        operation_name: opts.operation_name,
        model_name: opts.model_name,
        issue_id: opts.issue_id,
        retry_attempt: attempt,
        counts_toward_totals: isFinalAttempt,
      };
      await postAnthropicRun(runTree, traceOptions, {
        inputs: opts.inputs,
        error: lastErr.message,
        modelName: opts.model_name,
        inputTokens: 0,
        outputTokens: 0,
        status: "error",
      });

      const classified = classifyError(err);
      // Agent SDK often surfaces API failures as plain Errors; keep message heuristics as a fallback.
      // The regex applies only to status-less errors, so a 400/401 mentioning "rate limit" is not retried.
      const isRetryable =
        classified.status === undefined
          ? classified.retryable ||
            /timeout|ECONNRESET|529|overloaded|rate.limit|socket hang up/i.test(lastErr.message)
          : classified.retryable;
      await step.finish({ status: !isRetryable || isFinalAttempt ? "failed" : "retried", error: classified });
      if (!isRetryable || isFinalAttempt) break;
      const delay =
        classified.retryAfterMs !== undefined
          ? Math.min(classified.retryAfterMs, 60_000)
          : Math.floor(Math.random() * Math.min(1000 * 2 ** attempt, 30000));
      logger.warn(
        "claude",
        `agent-sdk retry requestId=${classified.requestId ?? "n/a"} kind=${classified.kind} attempt=${attempt + 1} model=${opts.model_name} waitMs=${delay}`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  if (lastErr) throw lastErr;
}

/** Attach aggregated Anthropic usage to the root pipeline LangSmith run. */
export function attachPipelineRootSummary(runTree: RunTree): void {
  try {
    const summary = getPipelineContext()?.accumulator.summarize();
    if (!summary) return;

    runTree.outputs = {
      ...(runTree.outputs ?? {}),
      anthropic_usage_summary: summary,
    };
    runTree.extra = {
      ...runTree.extra,
      metadata: {
        ...(runTree.extra?.metadata as Record<string, unknown> ?? {}),
        anthropic_call_count: summary.anthropic_call_count,
        input_tokens: summary.input_tokens,
        output_tokens: summary.output_tokens,
        total_tokens: summary.total_tokens,
        models_used: summary.models_used,
        usage_by_agent: summary.usage_by_agent,
      },
    };
  } catch {
    // tracing must not break the pipeline
  }
}

export const runIssueResolutionPipeline = traceable(
  async (fn: () => Promise<void>) => {
    const runTree = getCurrentRunTree();
    if (runTree) setPipelineRootRunTree(runTree);
    return fn();
  },
  {
    name: "ForgeAI",
    run_type: "chain",
    on_end: (runTree) => attachPipelineRootSummary(runTree),
  },
);
