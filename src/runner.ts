/**
 * Benchmark runner.
 *
 * Each run is an isolated, fresh Pi agent session:
 * - new session file in the run directory
 * - empty workspace directory as cwd
 * - no extensions, skills, prompt templates, themes or context files loaded,
 *   so the benchmark extension never re-enters itself
 * - the model and thinking level are pinned per run
 */

import fs from "node:fs";
import path from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { RunMetrics } from "./metrics.ts";
import { engineLogPath, fetchLocalConfig, parseEngineStartArgs, LlamaTimingsTap, probeLlamaServer, StrataMetricsPoller, strataMetricsUrl, type StrataSnapshot } from "./native-metrics.ts";
import { liveLine } from "./format.ts";
import { hashPrompt } from "./prompts.ts";
import { evaluateCompliance } from "./compliance.ts";
import { findArtifact } from "./artifact.ts";
import { validateArtifact } from "./browser.ts";
import { determineOutcome } from "./outcome.ts";
import type { ArtifactReport, BrowserReport, ComplianceReport, LocalConfigSnapshot, RunResult } from "./types.ts";
import { compactJson, summarizeToolResult, type BenchmarkForwardEvent } from "./transcript.ts";

export interface RunConfig {
  benchmark: string;
  prompt: string;
  promptVersion: string;
  expectedArtifact: string;
  model: any;
  thinkingLevel: string;
  timeoutMs: number;
  settleMs: number;
  viewport: { width: number; height: number };
  runIndex: number;
  agentDir: string;
  benchRoot: string;
  runBrowser: boolean;
  fake?: boolean;
  fakeArtifactPath?: string;
  onProgress?: (line: string) => void;
  /** Ordered, read-only projection of child-session activity for the parent transcript. */
  onTranscriptEvent?: (event: BenchmarkForwardEvent) => void;
  signal?: AbortSignal;
  /**
   * Provider configurations already resolved by the parent Pi process (from
   * ctx.modelRegistry). These are re-registered on the isolated child session's
   * ModelRuntime so custom/local providers such as `strata-auto` keep working
   * even though extensions are disabled inside the benchmark session.
   */
  inheritedProviders?: Array<{ provider: string; config: any }>;
  /**
   * Optional base directory for agent workspaces (default: inside the run dir).
   * Set PI_BENCHMARK_WORKSPACE_ROOT to keep workspaces out of the results tree.
   */
  workspaceRoot?: string;
}

/**
 * Hostnames that are local loopback addresses. Used for the harmless local API key
 * fallback below. `localhost`, `127.0.0.1` and `::1` never require /login or OAuth
 * and never need a real credential.
 */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLocalUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl || !baseUrl.trim()) return false;
  try {
    return LOCAL_HOSTS.has(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Prepare an inherited provider config for the child session.
 *
 * If a provider points at a local-loopback OpenAI-compatible endpoint and no API key
 * is configured, inject the harmless placeholder `local` so the Pi SDK does not demand
 * real authentication for a keyless local server. Remote providers are returned
 * untouched, preserving normal OpenRouter/Anthropic/OpenAI/OAuth behaviour.
 */
export function applyLocalApiKeyFallback(provider: string, config: any): any {
  if (!config || typeof config !== "object") return config;
  if (!isLocalUrl(config.baseUrl)) return config;
  if (config.apiKey || config.oauth || config.authHeader === false) return config;
  return { ...config, apiKey: "local" };
}

/**
 * Build a child ModelRuntime for an isolated benchmark session.
 *
 * It starts from the ordinary agent configuration (so remote providers such as
 * OpenRouter read their normal credentials from auth.json / models.json) and then
 * re-registers the provider configurations inherited from the parent Pi process
 * (e.g. the extension-registered `strata-auto` provider). This loses the fresh
 * authentication lookup that dropped the local provider config.
 */
export async function buildChildModelRuntime(
  agentDir: string,
  inheritedProviders?: Array<{ provider: string; config: any }>,
): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
    modelsStorePath: path.join(agentDir, "models-store.json"),
    refreshOnCreate: false,
  });
  for (const entry of inheritedProviders ?? []) {
    if (entry?.provider && entry?.config) {
      try {
        modelRuntime.registerProvider(entry.provider, applyLocalApiKeyFallback(entry.provider, entry.config));
      } catch (error) {
        // A broken inherited provider must not take the whole benchmark down.
        console.error(`Ignoring inherited provider ${entry.provider}: ${(error as Error).message}`);
      }
    }
  }
  return modelRuntime;
}

export interface RunPaths {
  runDir: string;
  workspace: string;
  sessionDir: string;
  screenshotPath: string;
}

function slug(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").toLowerCase();
}

export function buildRunPaths(cfg: RunConfig, timestamp: string): RunPaths {
  const modelSlug = slug(`${cfg.model.provider}/${cfg.model.id}`);
  const runName = `run-${String(cfg.runIndex).padStart(2, "0")}`;
  const runDir = path.join(
    cfg.benchRoot,
    cfg.benchmark,
    timestamp,
    modelSlug,
    runName,
  );
  const workspace = cfg.workspaceRoot
    ? path.join(cfg.workspaceRoot, `${modelSlug}-${timestamp}-${runName}`)
    : path.join(runDir, "workspace");
  return {
    runDir,
    workspace,
    sessionDir: path.join(runDir, "session"),
    screenshotPath: path.join(runDir, "screenshot.png"),
  };
}

/** Workspace placement honouring PI_BENCHMARK_WORKSPACE_ROOT when configured. */
export function configuredWorkspaceRoot(): string | undefined {
  const value = process.env.PI_BENCHMARK_WORKSPACE_ROOT;
  return value && value.trim() ? path.resolve(value) : undefined;
}

export async function runBenchmark(cfg: RunConfig): Promise<RunResult> {
  const startedAt = new Date();
  const timestamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const paths = buildRunPaths(cfg, timestamp);
  fs.mkdirSync(paths.workspace, { recursive: true });
  fs.mkdirSync(paths.sessionDir, { recursive: true });

  const metrics = new RunMetrics();
  let timedOut = false;
  let harnessError: string | null = null;
  let agentMs = 0;
  let sessionFile: string | null = null;
  const nativeFinalizers: Promise<void>[] = [];
  let nativeCompleted = 0;
  let llamaCompleted = 0;
  const llamaTap = new LlamaTimingsTap();

  metrics.start();
  // Record the local Strata engine configuration (spec, min-p, expert cache, ctx, ...)
  // once, before the agent starts; unreachable or non-Strata providers leave it absent.
  const configUrl = strataMetricsUrl(cfg.model.provider, cfg.inheritedProviders ?? []);
  const runtimeConfig = configUrl ? await fetchLocalConfig(configUrl) : undefined;
  // Launch arguments (--spec, --spec-min-p, ...) come from the TUI engine log of the model
  // the running engine reports. Read only while /metrics answers: with no engine up, the
  // log describes an earlier launch, not this run.
  const startArgs = runtimeConfig ? parseEngineStartArgs(engineLogPath(runtimeConfig.engineModel ?? cfg.model.id)) : null;
  const localConfig: LocalConfigSnapshot | undefined = runtimeConfig ? { ...runtimeConfig, ...startArgs } : undefined;
  const forward = (event: Omit<BenchmarkForwardEvent, "atMs"> & { atMs?: number }) =>
    cfg.onTranscriptEvent?.({ ...event, atMs: event.atMs ?? metrics.elapsedMs() });
  forward({ kind: "phase", title: "Preparing isolated benchmark workspace" });

  if (cfg.fake) {
    // Harness self-test: pretend an agent wrote the artifact, so the whole
    // pipeline (discovery, browser validation, visual gate, storage, report)
    // runs without spending model tokens.
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    fs.copyFileSync(cfg.fakeArtifactPath!, path.join(paths.workspace, cfg.expectedArtifact));
    forward({ kind: "assistant", title: "Agent progress", text: "Creating the benchmark artifact from the fixture." });
    metrics.beginAssistantMessage();
    await sleep(1200); // prefill
    metrics.contentStarted();
    await sleep(3000); // generation
    metrics.endAssistantMessage({ output: 1200, input: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } }, "toolUse");
    await sleep(1500); // tool execution
    metrics.toolCall(false);
    forward({ kind: "tool_end", title: "write completed", text: cfg.expectedArtifact });
    metrics.beginAssistantMessage();
    await sleep(800);
    metrics.contentStarted();
    await sleep(2500);
    metrics.endAssistantMessage({ output: 800, input: 900, cacheRead: 0, cacheWrite: 0, cost: { total: 0.04 } }, "stop");
  } else {
    try {
    const settingsManager = SettingsManager.create(paths.workspace, cfg.agentDir);
    const resourceLoader = new DefaultResourceLoader({
      cwd: paths.workspace,
      agentDir: cfg.agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await resourceLoader.reload();

    const sessionManager = SessionManager.create(paths.workspace, paths.sessionDir);
    sessionFile = sessionManager.getSessionFile() ?? null;

    // Reuse the already-resolved Pi provider configuration on the child session so
    // custom/local providers (strata-auto) and remote providers (OpenRouter, ...)
    // authenticate identically to the parent session instead of via a fresh lookup
    // that loses extension-registered providers.
    const modelRuntime = await buildChildModelRuntime(cfg.agentDir, cfg.inheritedProviders);
    const metricsUrl = strataMetricsUrl(cfg.model.provider, cfg.inheritedProviders ?? []);
    let nativePoller: StrataMetricsPoller | null = null;
    let nativeSnapshot: StrataSnapshot | null = null;
    let nativeRequests = 0;
    if (metricsUrl) {
      nativePoller = new StrataMetricsPoller(metricsUrl, 300, 500, (snapshot) => {
        nativeSnapshot = snapshot;
        if (snapshot && !snapshot.completed) metrics.setActiveNative(snapshot.outputTokens, snapshot.liveTps);
        if (snapshot) cfg.onProgress?.(`${snapshot.ppTps > 0 && snapshot.liveTps === 0 ? `Reading PP ${snapshot.ppTps.toFixed(0)} tok/s` : `Generating native Live ${snapshot.liveTps.toFixed(1)}`} taskAvg ${metrics.snapshot().weightedTps.toFixed(1)}`);
      });
      await nativePoller.start();
      // llama-server (no Strata /metrics JSON): ask for timings_per_token from the first
      // request on, not only after request 1 has shown its timings.
      if (await probeLlamaServer(metricsUrl)) llamaTap.markDetected();
    }
    // ModelRuntime.streamSimple is the actual child provider-request boundary,
    // before the provider sends the HTTP request (message_start is too late).
    // Every request also gets a read-only tap on its raw stream events: a
    // llama-server stream carries `timings` (see parseLlamaTimings), which then
    // wins over Strata /metrics for that request.
    const originalStreamSimple = modelRuntime.streamSimple.bind(modelRuntime);
    modelRuntime.streamSimple = ((model: any, context: any, options?: any) => {
      nativePoller?.beginNativeRequest();
      llamaTap.begin();
      nativeRequests++;
      return originalStreamSimple(model, context, llamaTap.wrapOptions(options, (live) => {
        // Live exact counts: wrapOptions requests timings_per_token once llama-server is
        // known (probed via /props before the run, or seen in an earlier request's timings).
        metrics.setActiveNative(live.outputTokens, live.liveTps);
      }));
    }) as typeof modelRuntime.streamSimple;

    const { session } = await createAgentSession({
      cwd: paths.workspace,
      agentDir: cfg.agentDir,
      model: cfg.model,
      thinkingLevel: cfg.thinkingLevel as any,
      modelRuntime,
      sessionManager,
      resourceLoader,
      settingsManager,
    });

    const unsubscribe = session.subscribe((event: any) => {
      // Codemode nested tools belong to the one visible top-level codemode call.
      // Counting both levels would inflate tool and error metrics.
      if (event.parentToolCallId && /^tool_execution_/.test(String(event.type))) return;
      if (event.type === "message_start" && event.message?.role === "assistant") {
        metrics.beginAssistantMessage();
      } else if (event.type === "message_update") {
        const assistantEvent = event.assistantMessageEvent;
        if (
          assistantEvent?.type === "text_start" ||
          assistantEvent?.type === "thinking_start" ||
          assistantEvent?.type === "toolcall_start"
        ) {
          metrics.contentStarted();
          cfg.onProgress?.(liveLine(metrics.snapshot(), { live: true }));
        } else if (
          assistantEvent?.type === "text_delta" ||
          assistantEvent?.type === "thinking_delta" ||
          assistantEvent?.type === "toolcall_delta"
        ) {
          // Streaming character deltas -> estimated partial token count. Reconciled to
          // exact usage.output at message_end.
          metrics.outputDelta(assistantEvent.delta ?? "");
          cfg.onProgress?.(liveLine(metrics.snapshot(), { live: true }));
        }
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        const reason = event.message.stopReason ?? "stop";
        // On an interrupted turn (timeout/abort/error) the terminal usage is unreliable
        // (often 0), so preserve the accumulated partial estimate instead of resetting it.
        if (reason === "aborted" || reason === "error") {
          metrics.endAssistantMessagePartial(reason);
        } else {
          metrics.endAssistantMessage(event.message.usage, reason);
        }
        const llama = llamaTap.take();
        if (llama && metrics.reconcileLastWithNative(llama.outputTokens, llama.decodeSeconds)) {
          nativeCompleted++;
          llamaCompleted++;
          // llama-server answers /metrics with 501 (or Prometheus text): stop polling it.
          if (nativePoller) { nativePoller.stop(); nativePoller = null; }
        } else if (nativePoller) {
          nativeFinalizers.push(nativePoller.finalizeRequest().then((native) => {
            if (native?.completed && metrics.reconcileLastWithNative(native.outputTokens, native.decodeSeconds)) nativeCompleted++;
          }).catch(() => undefined));
        }
        cfg.onProgress?.(liveLine(metrics.snapshot()));
        const assistantText = (Array.isArray(event.message.content) ? event.message.content : [])
          .filter((part: any) => part?.type === "text")
          .map((part: any) => String(part.text ?? ""))
          .join("\n").trim();
        if (assistantText) forward({
          kind: "assistant",
          title: `Agent message · ${reason}`,
          text: assistantText.length > 600 ? `${assistantText.slice(0, 600)}…` : assistantText,
          expandedText: assistantText.length > 600 ? assistantText : undefined,
          isError: reason === "error" || reason === "aborted",
        });
      } else if (event.type === "tool_execution_start") {
        cfg.onProgress?.(`Validating… taskAvg ${metrics.snapshot().weightedTps.toFixed(1)}`);
        forward({ kind: "tool_start", title: `${event.toolName} running`, text: compactJson(event.args) });
      } else if (event.type === "tool_execution_end") {
        metrics.toolCall(Boolean(event.isError));
        cfg.onProgress?.(`Validating… taskAvg ${metrics.snapshot().weightedTps.toFixed(1)}`);
        const summary = summarizeToolResult(event.result);
        forward({
          kind: "tool_end",
          title: `${event.toolName} ${event.isError ? "failed" : "completed"}`,
          text: summary.short,
          expandedText: summary.full,
          isError: Boolean(event.isError),
        });
      } else if (event.type === "compaction_start") {
        forward({ kind: "phase", title: "Context compaction started" });
      } else if (event.type === "compaction_end") {
        forward({ kind: event.errorMessage ? "error" : "recovery", title: event.errorMessage ? "Context compaction failed" : "Context compaction completed", text: event.errorMessage });
      } else if (event.type === "auto_retry_start") {
        forward({ kind: "error", title: `Automatic retry ${event.attempt ?? ""}`.trim(), text: event.error ?? event.errorMessage });
      } else if (event.type === "auto_retry_end") {
        forward({ kind: event.success ? "recovery" : "error", title: event.success ? "Automatic retry recovered" : "Automatic retry failed", text: event.finalError });
      }
    });

    const onOuterAbort = () => {
      timedOut = true;
      metrics.markAborted();
      session.abort().catch(() => undefined);
    };
    if (cfg.signal) cfg.signal.addEventListener("abort", onOuterAbort);

    const timer = setTimeout(() => {
      timedOut = true;
      metrics.markAborted();
      session.abort().catch(() => undefined);
    }, cfg.timeoutMs);

    try {
      await session.prompt(cfg.prompt);
    } finally {
      clearTimeout(timer);
      if (cfg.signal) cfg.signal.removeEventListener("abort", onOuterAbort);
      unsubscribe();
      await Promise.all(nativeFinalizers);
      nativePoller?.stop();
      session.dispose();
    }

    agentMs = metrics.elapsedMs();
  } catch (error) {
    harnessError = `session failed: ${(error as Error).message}`;
    forward({ kind: "error", title: "Benchmark session failed", text: (error as Error).message, isError: true });
  }
  }

  metrics.finish();
  const baseSnapshot = metrics.snapshot();
  const requestCount = baseSnapshot.generations;
  const accuracy = nativeCompleted === 0 ? "estimated" : nativeCompleted === requestCount ? "native" : "mixed";
  const snapshot = {
    ...baseSnapshot,
    measurementAccuracy: accuracy as "native" | "mixed" | "estimated",
    measurementSource: llamaCompleted > 0
      ? (llamaCompleted === nativeCompleted ? "llama-server stream timings (per request)" : "llama-server stream timings + Strata native")
      : nativeCompleted > 0 ? "Strata native (exclusive-use assumption)" : "provider usage / streamed estimate",
    nativeRequests: nativeCompleted,
  };

  const artifact = findArtifact(paths.workspace, cfg.expectedArtifact);
  forward({ kind: "phase", title: artifact.found ? "Artifact discovered" : "Artifact discovery failed", text: artifact.path ?? cfg.expectedArtifact, isError: !artifact.found });

  const browser: BrowserReport = {
    attempted: false,
    skipped: false,
    ok: false,
    browser: null,
    browserName: null,
    durationMs: 0,
    errors: [],
    consoleErrors: [],
    canvas: false,
    canvasWidth: 0,
    canvasHeight: 0,
    threeLoaded: false,
    webgl: false,
    bodyTextLength: 0,
    screenshotPath: null,
    screenshotWidth: 0,
    screenshotHeight: 0,
    visual: null,
  };

  if (!cfg.runBrowser) {
    browser.skipped = true;
    browser.errors.push("browser validation disabled by --no-browser");
  } else if (artifact.found) {
    cfg.onProgress?.(`Validating… taskAvg ${metrics.snapshot().weightedTps.toFixed(1)}`);
    forward({ kind: "phase", title: "Running browser validation and screenshot capture" });
    const report = await validateArtifact({
      htmlPath: artifact.path!,
      screenshotPath: paths.screenshotPath,
      timeoutMs: 30000,
      settleMs: cfg.settleMs,
      viewport: cfg.viewport,
    });
    Object.assign(browser, report);
  }

  const visual = browser.visual ?? null;

  // Compliance validation against the produced artifact source + runtime facts.
  let compliance: ComplianceReport | null = null;
  if (artifact.found && artifact.path) {
    try {
      const source = fs.readFileSync(artifact.path, "utf8");
      compliance = evaluateCompliance(source, browser.runtime, artifact.sizeBytes);
    } catch {
      compliance = null;
    }
  }

  const { outcome, reasons } = determineOutcome({
    metrics: snapshot,
    artifact,
    browser,
    visual,
    timedOut,
    harnessError,
    compliance,
  });

  const modelSlug = slug(`${cfg.model.provider}/${cfg.model.id}`);

  const idParts = [cfg.benchmark, timestamp, modelSlug, `run-${String(cfg.runIndex).padStart(2, "0")}`];

  // Persist the exact prompt that was sent so every run is reproducible and the
  // hash can be re-verified byte-for-byte against the canonical asset.
  const promptHash = hashPrompt(cfg.prompt);
  fs.writeFileSync(path.join(paths.runDir, "prompt.txt"), cfg.prompt, "utf8");

  return {
    id: idParts.join("-"),
    benchmark: cfg.benchmark,
    benchmarkVersion: cfg.promptVersion,
    promptHash,
    promptVersion: cfg.promptVersion,
    runIndex: cfg.runIndex,
    timestamp: startedAt.toISOString(),
    model: {
      provider: cfg.model.provider,
      id: cfg.model.id,
      name: cfg.model.name ?? cfg.model.id,
      contextWindow: typeof cfg.model.contextWindow === "number" ? cfg.model.contextWindow : undefined,
      maxTokens: typeof cfg.model.maxTokens === "number" ? cfg.model.maxTokens : undefined,
    },
    thinkingLevel: cfg.thinkingLevel,
    workspace: paths.workspace,
    runDir: paths.runDir,
    sessionFile,
    outcome,
    reasons,
    metrics: snapshot,
    artifact,
    browser,
    visual: visual ?? {
      ok: false,
      width: 0,
      height: 0,
      meanLuminance: 0,
      luminanceStdDev: 0,
      blackFraction: 0,
      whiteFraction: 0,
      uniqueColors: 0,
      meanSaturation: 0,
      reasons: ["no screenshot captured"],
    },
    compliance,
    timings: { agentMs, validationMs: browser.durationMs },
    localConfig,
  };
}
