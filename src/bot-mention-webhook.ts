import fs from "fs";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";
import { pathToFileURL } from "url";
import { coerceSecretRef } from "openclaw/plugin-sdk/config-runtime";
import type { ClawdbotConfig } from "../runtime-api.js";
import { resolveFeishuRuntimeAccount } from "./accounts.js";
import { resolveBotMentionAgentId } from "./bot-mention-targets.js";
import { normalizeSecretInputString } from "./secret-input.js";
import { getFeishuRuntime } from "./runtime.js";
import { getBotMentionEmitter } from "./bot-mention-emitter.js";
import { detectIdType, normalizeFeishuTarget } from "./targets.js";
import type { BotMentionMappingValue, FeishuConfig } from "./types.js";

interface BotMentionConfig {
  enabled: boolean;
  webhookUrl: string;
  webhookToken: string;
  pollingInterval: number;
  timeout: number;
  queueFile: string;
  botMapping: Record<string, BotMentionMappingValue>;
}

const LEGACY_DEFAULT_BOT_MENTION_CONFIG: BotMentionConfig = {
  enabled: false,
  webhookUrl: "http://127.0.0.1:18789/hooks/agent",
  webhookToken: "",
  pollingInterval: 5000,
  timeout: 30000,
  queueFile: path.join(os.homedir(), ".openclaw", "feishu-mention-queue.json"),
  botMapping: {},
};

interface PendingMention {
  id: string;
  chatId: string;
  messageId: string;
  targetBot: string;
  targetAgentId: string;
  text: string;
  rawText: string;
  timestamp: number;
  retryCount: number;
  accountId?: string;
}

type ProcessMessageResult = "completed" | "dropped" | "retry";

interface ResolvedSessionTarget {
  sessionKey: string;
  hasExistingSession: boolean;
}

interface GatewayRpcConfig {
  url: string;
  token: string;
  requestTimeout: number;
  bundlePath: string;
}

type GatewayClientInstance = {
  start(): void;
  request<T = Record<string, unknown>>(
    method: string,
    params?: unknown,
    opts?: { expectFinal?: boolean; timeoutMs?: number | null },
  ): Promise<T>;
  stopAndWait(opts?: { timeoutMs?: number }): Promise<void>;
};

type GatewayClientConstructor = new (opts: {
  url?: string;
  requestTimeoutMs?: number;
  token?: string;
  onHelloOk?: () => void;
  onConnectError?: (err: Error) => void;
}) => GatewayClientInstance;

const MAX_CONCURRENT_LANES = 4;
const GATEWAY_RPC_IDLE_TIMEOUT_MS = 30_000;
const GATEWAY_RPC_STOP_TIMEOUT_MS = 2_000;

function buildPendingMentionDedupKey(
  mention: Pick<PendingMention, "messageId" | "chatId" | "targetAgentId">,
): string {
  return [
    normalizeString(mention.messageId) ?? "",
    normalizeChatId(mention.chatId) ?? "",
    normalizeString(mention.targetAgentId)?.toLowerCase() ?? "",
  ].join("::");
}

function extractMentionedBots(text: string): string[] {
  const bots: string[] = [];
  const mentionRegex = /@(机器人)?([A-Za-z0-9_\u4e00-\u9fa5-]+)/g;
  let match: RegExpExecArray | null;

  while ((match = mentionRegex.exec(text)) !== null) {
    const botName = match[2];
    if (botName && botName.length > 0) {
      bots.push(botName);
    }
  }

  return [...new Set(bots)];
}

function stripMentions(text: string): string {
  return text.replace(/@(机器人)?[A-Za-z0-9_\u4e00-\u9fa5-]+/g, "").trim();
}

function normalizeString(value: unknown): string | undefined {
  return normalizeSecretInputString(value);
}

function normalizeChatId(value: string | undefined): string | null {
  const raw = normalizeString(value);
  if (!raw) {
    return null;
  }
  return normalizeFeishuTarget(raw) ?? raw;
}

function buildSessionRpcIdempotencyKey(
  mention: Pick<PendingMention, "messageId" | "chatId" | "targetAgentId">,
): string {
  return `feishu-bot-mention:${buildPendingMentionDedupKey(mention)}`;
}

function buildPendingMentionLaneKey(
  mention: Pick<PendingMention, "chatId" | "targetAgentId" | "accountId">,
): string {
  return [
    normalizeString(mention.accountId)?.toLowerCase() ?? "",
    normalizeChatId(mention.chatId) ?? "",
    normalizeString(mention.targetAgentId)?.toLowerCase() ?? "",
  ].join("::");
}

function groupPendingMentionsByLane(pending: PendingMention[]): PendingMention[][] {
  const lanes = new Map<string, PendingMention[]>();
  for (const mention of pending) {
    const laneKey = buildPendingMentionLaneKey(mention);
    const lane = lanes.get(laneKey);
    if (lane) {
      lane.push(mention);
      continue;
    }
    lanes.set(laneKey, [mention]);
  }
  return Array.from(lanes.values());
}

async function runWithConcurrencyLimit<T>(
  items: readonly T[],
  limit: number,
  handler: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const concurrency = Math.max(1, Math.min(items.length, Math.floor(limit) || 1));
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) {
        return;
      }
      await handler(items[currentIndex]);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

function listConfiguredAgentIds(rootConfig: Record<string, unknown> | undefined): Set<string> {
  const agents = rootConfig?.agents;
  if (!agents || typeof agents !== "object") {
    return new Set();
  }
  const list = (agents as { list?: Array<{ id?: unknown; name?: unknown }> }).list;
  if (!Array.isArray(list)) {
    return new Set();
  }
  return new Set(
    list.flatMap((entry) => {
      const values = [normalizeString(entry.id), normalizeString(entry.name)].filter(Boolean);
      return values as string[];
    }),
  );
}

function resolveDefaultAgentId(rootConfig: Record<string, unknown> | undefined): string | undefined {
  const acp = rootConfig?.acp;
  if (!acp || typeof acp !== "object") {
    return undefined;
  }
  return normalizeString((acp as Record<string, unknown>).defaultAgent);
}

function resolveWebhookToken(params: {
  feishuConfig: FeishuConfig | undefined;
  rootConfig: Record<string, unknown> | undefined;
  defaults: BotMentionConfig;
}): string | undefined {
  const direct = normalizeString(params.feishuConfig?.botMentionWebhook?.webhookToken);
  if (direct) {
    return direct;
  }
  const ref = coerceSecretRef(params.feishuConfig?.botMentionWebhook?.webhookToken);
  if (ref?.source === "env") {
    const envValue = normalizeString(process.env[ref.id]);
    if (envValue) {
      return envValue;
    }
  }
  const hooks = params.rootConfig?.hooks;
  if (hooks && typeof hooks === "object") {
    const hooksToken = normalizeString((hooks as Record<string, unknown>).token);
    if (hooksToken) {
      return hooksToken;
    }
  }
  return params.defaults.webhookToken;
}

function resolveWebhookUrl(params: {
  feishuConfig: FeishuConfig | undefined;
  rootConfig: Record<string, unknown> | undefined;
  defaults: BotMentionConfig;
}): string {
  const explicit = normalizeString(params.feishuConfig?.botMentionWebhook?.webhookUrl);
  if (explicit) {
    return explicit;
  }
  const hooks =
    params.rootConfig?.hooks && typeof params.rootConfig.hooks === "object"
      ? (params.rootConfig.hooks as Record<string, unknown>)
      : undefined;
  const hooksPath = normalizeString(hooks?.path) ?? "/hooks";
  const normalizedHooksPath = hooksPath.startsWith("/") ? hooksPath : `/${hooksPath}`;
  const gateway =
    params.rootConfig?.gateway && typeof params.rootConfig.gateway === "object"
      ? (params.rootConfig.gateway as Record<string, unknown>)
      : undefined;
  const gatewayPort =
    typeof gateway?.port === "number" && Number.isFinite(gateway.port) && gateway.port > 0
      ? gateway.port
      : 18789;
  return `http://127.0.0.1:${gatewayPort}${normalizedHooksPath}/agent`;
}

function resolveGatewayRpcToken(rootConfig: Record<string, unknown> | undefined): string | undefined {
  const gateway =
    rootConfig?.gateway && typeof rootConfig.gateway === "object"
      ? (rootConfig.gateway as Record<string, unknown>)
      : undefined;
  const auth =
    gateway?.auth && typeof gateway.auth === "object"
      ? (gateway.auth as Record<string, unknown>)
      : undefined;
  const direct = normalizeString(auth?.token);
  if (direct) {
    return direct;
  }
  const ref = coerceSecretRef(auth?.token);
  if (ref?.source === "env") {
    const envValue = normalizeString(process.env[ref.id]);
    if (envValue) {
      return envValue;
    }
  }
  return undefined;
}

function findMethodScopesBundleInDir(dir: string): string | undefined {
  if (!fs.existsSync(dir)) {
    return undefined;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const match = entries.find((entry) => /^method-scopes-.*\.js$/.test(entry));
  return match ? path.join(dir, match) : undefined;
}

function resolveGatewayMethodScopesBundlePathFromMainScript(mainScript: string): string | undefined {
  const candidateDirs = new Set<string>();
  const resolvedMainScript = path.resolve(mainScript);
  const addScriptCandidates = (scriptPath: string) => {
    const scriptDir = path.dirname(scriptPath);
    candidateDirs.add(scriptDir);
    candidateDirs.add(path.join(scriptDir, "dist"));
    candidateDirs.add(path.resolve(scriptDir, "..", "dist"));
  };

  addScriptCandidates(resolvedMainScript);
  try {
    const realMainScript = fs.realpathSync(resolvedMainScript);
    addScriptCandidates(realMainScript);
  } catch {
    // Ignore realpath failures; the resolved path candidates above are enough.
  }

  for (const dir of candidateDirs) {
    const match = findMethodScopesBundleInDir(dir);
    if (match) {
      return match;
    }
  }

  return undefined;
}

function resolveGatewayMethodScopesBundlePath(): string | undefined {
  const override = normalizeString(process.env.OPENCLAW_GATEWAY_METHOD_SCOPES_BUNDLE);
  if (override && fs.existsSync(override)) {
    return override;
  }

  const mainScript = normalizeString(process.argv[1]);
  if (!mainScript) {
    return undefined;
  }

  return resolveGatewayMethodScopesBundlePathFromMainScript(mainScript);
}

function resolveGatewayRpcConfig(
  rootConfig: Record<string, unknown> | undefined,
  timeout: number,
): GatewayRpcConfig | null {
  const token = resolveGatewayRpcToken(rootConfig);
  if (!token) {
    return null;
  }
  const gateway =
    rootConfig?.gateway && typeof rootConfig.gateway === "object"
      ? (rootConfig.gateway as Record<string, unknown>)
      : undefined;
  const gatewayPort =
    typeof gateway?.port === "number" && Number.isFinite(gateway.port) && gateway.port > 0
      ? gateway.port
      : 18789;
  const bundlePath = resolveGatewayMethodScopesBundlePath();
  if (!bundlePath) {
    return null;
  }
  return {
    url: `ws://127.0.0.1:${gatewayPort}`,
    token,
    requestTimeout: Math.max(1, timeout),
    bundlePath,
  };
}

function resolveBotMentionConfig(rootConfig: Record<string, unknown> | undefined): BotMentionConfig {
  const defaults = LEGACY_DEFAULT_BOT_MENTION_CONFIG;
  const channels = rootConfig?.channels;
  const feishuConfig =
    channels && typeof channels === "object"
      ? ((channels as Record<string, unknown>).feishu as FeishuConfig | undefined)
      : undefined;
  const configured = feishuConfig?.botMentionWebhook;

  return {
    enabled: configured?.enabled ?? defaults.enabled,
    webhookUrl: resolveWebhookUrl({ feishuConfig, rootConfig, defaults }),
    webhookToken: resolveWebhookToken({ feishuConfig, rootConfig, defaults }) ?? defaults.webhookToken,
    pollingInterval: configured?.pollingIntervalMs ?? defaults.pollingInterval,
    timeout: configured?.timeoutMs ?? defaults.timeout,
    queueFile: normalizeString(configured?.queueFile) ?? defaults.queueFile,
    botMapping:
      configured?.botMapping && Object.keys(configured.botMapping).length > 0
        ? configured.botMapping
        : defaults.botMapping,
  };
}

function buildGatewayRpcConfigKey(config: GatewayRpcConfig): string {
  return JSON.stringify([config.url, config.token, config.requestTimeout, config.bundlePath]);
}

let gatewayClientBundlePath: string | null = null;
let gatewayClientConstructorPromise: Promise<GatewayClientConstructor | null> | null = null;

async function loadGatewayClientConstructor(
  bundlePath: string,
): Promise<GatewayClientConstructor | null> {
  if (gatewayClientBundlePath === bundlePath && gatewayClientConstructorPromise) {
    return gatewayClientConstructorPromise;
  }
  gatewayClientBundlePath = bundlePath;
  gatewayClientConstructorPromise = (async () => {
    try {
      const module = await import(pathToFileURL(bundlePath).href);
      const ctor = Object.values(module).find(
        (value) => typeof value === "function" && value.name === "GatewayClient",
      );
      if (!ctor) {
        console.error(
          `[feishu-bot-mention] GatewayClient export not found in ${bundlePath}; falling back to webhook delivery`,
        );
        return null;
      }
      return ctor as GatewayClientConstructor;
    } catch (error) {
      console.error(
        `[feishu-bot-mention] Failed to load gateway client bundle ${bundlePath}; falling back to webhook delivery:`,
        error,
      );
      return null;
    }
  })();
  return gatewayClientConstructorPromise;
}

async function verifyFeishuMessage(
  messageId: string,
  appId: string,
  appSecret: string,
): Promise<boolean> {
  try {
    const { createFeishuClient } = await import("./client.js");
    const client = createFeishuClient({ appId, appSecret });
    const response = await client.im.message.get({
      path: { message_id: messageId },
    });
    return response.code === 0;
  } catch (error) {
    console.error(`[feishu-bot-mention] Failed to verify message ${messageId}:`, error);
    return false;
  }
}

function buildFeishuSessionKey(targetAgentId: string, chatId: string): string {
  const idType = detectIdType(chatId);
  const routeType = idType === "chat_id" ? "group" : "direct";
  return `agent:${targetAgentId}:feishu:${routeType}:${chatId}`;
}

async function resolveSessionKey(
  targetAgentId: string,
  chatId: string,
): Promise<ResolvedSessionTarget> {
  const fallbackSessionKey = buildFeishuSessionKey(targetAgentId, chatId);
  try {
    const sessionDir = path.join(os.homedir(), ".openclaw", "agents", targetAgentId, "sessions");
    if (!fs.existsSync(sessionDir)) {
      console.warn(
        `[feishu-bot-mention] Session directory not found for ${targetAgentId}, using ${fallbackSessionKey}`,
      );
      return { sessionKey: fallbackSessionKey, hasExistingSession: false };
    }

    const sessionsFile = path.join(sessionDir, "sessions.json");
    if (!fs.existsSync(sessionsFile)) {
      console.warn(
        `[feishu-bot-mention] sessions.json not found for ${targetAgentId}, using ${fallbackSessionKey}`,
      );
      return { sessionKey: fallbackSessionKey, hasExistingSession: false };
    }

    const sessionsData = JSON.parse(fs.readFileSync(sessionsFile, "utf-8")) as Record<
      string,
      { updatedAt?: number; sessionId?: string }
    >;

    const chatSessions = Object.entries(sessionsData)
      .filter(([key]) => key.startsWith(`agent:${targetAgentId}:feishu:`) && key.includes(chatId))
      .map(([key, entry]) => ({
        sessionKey: key,
        updatedAt: entry.updatedAt || 0,
        sessionId: entry.sessionId,
      }));

    if (chatSessions.length === 0) {
      console.warn(
        `[feishu-bot-mention] No existing session found for ${targetAgentId} in ${chatId}, using ${fallbackSessionKey}`,
      );
      return { sessionKey: fallbackSessionKey, hasExistingSession: false };
    }

    chatSessions.sort((a, b) => b.updatedAt - a.updatedAt);
    console.log(
      `[feishu-bot-mention] Found session for ${targetAgentId} in ${chatId}: ${chatSessions[0].sessionKey}`,
    );
    return {
      sessionKey: chatSessions[0].sessionKey,
      hasExistingSession: true,
    };
  } catch (error) {
    console.error(
      `[feishu-bot-mention] Error resolving session for ${targetAgentId}, using ${fallbackSessionKey}:`,
      error,
    );
    return { sessionKey: fallbackSessionKey, hasExistingSession: false };
  }
}

async function connectGatewayRpcClient(
  config: GatewayRpcConfig,
): Promise<GatewayClientInstance | null> {
  const GatewayClient = await loadGatewayClientConstructor(config.bundlePath);
  if (!GatewayClient) {
    return null;
  }
  return await new Promise<GatewayClientInstance>((resolve, reject) => {
    let settled = false;
    let timeout: NodeJS.Timeout | null = null;
    const client = new GatewayClient({
      url: config.url,
      token: config.token,
      requestTimeoutMs: config.requestTimeout,
      onHelloOk: () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeout) {
          clearTimeout(timeout);
        }
        resolve(client);
      },
      onConnectError: (error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeout) {
          clearTimeout(timeout);
        }
        void client.stopAndWait({ timeoutMs: 1_000 }).catch(() => {});
        reject(error);
      },
    });
    timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      void client.stopAndWait({ timeoutMs: 1_000 }).catch(() => {});
      reject(new Error(`gateway client hello timeout after ${config.requestTimeout}ms`));
    }, Math.min(config.requestTimeout, 10_000));
    timeout.unref?.();
    client.start();
  });
}

class SharedGatewayRpcClientManager {
  private client: GatewayClientInstance | null = null;
  private connectPromise: Promise<GatewayClientInstance | null> | null = null;
  private configKey: string | null = null;
  private activeUsers = 0;
  private idleTimer: NodeJS.Timeout | null = null;

  async withClient<T>(
    config: GatewayRpcConfig,
    callback: (client: GatewayClientInstance) => Promise<T>,
  ): Promise<T | null> {
    const client = await this.ensureClient(config);
    if (!client) {
      return null;
    }
    this.clearIdleTimer();
    this.activeUsers += 1;
    try {
      return await callback(client);
    } finally {
      this.activeUsers = Math.max(0, this.activeUsers - 1);
      this.scheduleIdleStop();
    }
  }

  invalidate(): void {
    this.clearIdleTimer();
    this.configKey = null;
    this.connectPromise = null;
    const client = this.client;
    this.client = null;
    if (!client) {
      return;
    }
    void client.stopAndWait({ timeoutMs: GATEWAY_RPC_STOP_TIMEOUT_MS }).catch(() => {});
  }

  async stop(): Promise<void> {
    this.clearIdleTimer();
    this.configKey = null;
    this.connectPromise = null;
    const client = this.client;
    this.client = null;
    if (!client) {
      return;
    }
    await client.stopAndWait({ timeoutMs: GATEWAY_RPC_STOP_TIMEOUT_MS }).catch(() => {});
  }

  private async ensureClient(config: GatewayRpcConfig): Promise<GatewayClientInstance | null> {
    const nextConfigKey = buildGatewayRpcConfigKey(config);
    if (this.configKey && this.configKey !== nextConfigKey) {
      await this.stop();
    }
    this.configKey = nextConfigKey;
    if (this.client) {
      return this.client;
    }
    if (!this.connectPromise) {
      this.connectPromise = connectGatewayRpcClient(config)
        .then((client) => {
          if (client) {
            this.client = client;
          }
          return client;
        })
        .finally(() => {
          this.connectPromise = null;
        });
    }
    return await this.connectPromise;
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) {
      return;
    }
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleStop(): void {
    if (this.activeUsers > 0 || !this.client) {
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.activeUsers > 0 || !this.client) {
        return;
      }
      const client = this.client;
      this.client = null;
      this.configKey = null;
      this.idleTimer = null;
      void client.stopAndWait({ timeoutMs: GATEWAY_RPC_STOP_TIMEOUT_MS }).catch(() => {});
    }, GATEWAY_RPC_IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }
}

const sharedGatewayRpcClientManager = new SharedGatewayRpcClientManager();

function isGatewaySessionNotFoundError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : normalizeString((error as { message?: unknown } | null | undefined)?.message) ?? "";
  if (message.includes("session not found")) {
    return true;
  }
  const details = (error as { details?: unknown } | null | undefined)?.details;
  return typeof details === "string" && details.includes("session not found");
}

function shouldInvalidateGatewayRpcClient(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : normalizeString((error as { message?: unknown } | null | undefined)?.message) ?? "";
  return (
    message.includes("gateway not connected") ||
    message.includes("gateway client stopped") ||
    message.includes("connect challenge") ||
    message.includes("socket hang up")
  );
}

async function triggerExistingSession(
  rootConfig: Record<string, unknown> | undefined,
  config: BotMentionConfig,
  mention: PendingMention,
  sessionKey: string,
): Promise<"sent" | "session_missing" | "unsupported" | "retry"> {
  const rpcConfig = resolveGatewayRpcConfig(rootConfig, config.timeout);
  if (!rpcConfig) {
    console.warn(
      "[feishu-bot-mention] Gateway session RPC not available; falling back to webhook delivery",
    );
    return "unsupported";
  }

  try {
    const result = await sharedGatewayRpcClientManager.withClient(rpcConfig, async (client) => {
      const sendResult = await client.request<{ runId?: string; status?: string }>("sessions.send", {
        key: sessionKey,
        message: mention.text,
        idempotencyKey: buildSessionRpcIdempotencyKey(mention),
      });
      const runId = normalizeString(sendResult?.runId);
      if (!runId) {
        console.warn(
          `[feishu-bot-mention] sessions.send returned without runId for ${sessionKey}; retrying later to preserve ordering`,
        );
        return "retry" as const;
      }
      await client.request(
        "agent.wait",
        {
          runId,
          timeoutMs: Math.max(1, config.timeout),
        },
        {
          timeoutMs: Math.max(1, config.timeout) + 5_000,
        },
      );
      console.log(`[feishu-bot-mention] sessions.send delivered to existing session ${sessionKey}`);
      return "sent" as const;
    });
    return result ?? "unsupported";
  } catch (error) {
    if (isGatewaySessionNotFoundError(error)) {
      console.warn(
        `[feishu-bot-mention] Existing session ${sessionKey} is no longer available; falling back to webhook delivery`,
      );
      return "session_missing";
    }
    if (shouldInvalidateGatewayRpcClient(error)) {
      sharedGatewayRpcClientManager.invalidate();
    }
    console.error(`[feishu-bot-mention] sessions.send failed for ${sessionKey}:`, error);
    return "retry";
  }
}

async function triggerWebhook(
  config: BotMentionConfig,
  mention: PendingMention,
  sessionKey: string,
): Promise<boolean> {
  try {
    const payload = {
      message: mention.text,
      name: "Bot Mention Proxy",
      agentId: mention.targetAgentId,
      sessionKey,
      wakeMode: "now",
      deliver: true,
      channel: "feishu",
      to: mention.chatId,
      accountId: mention.accountId,
      metadata: {
        source: "feishu-bot-mention",
        originalMessageId: mention.messageId,
        mentionedBot: mention.targetBot,
        retryCount: mention.retryCount,
      },
    };

    const response = await fetch(config.webhookUrl, {
      method: "POST",
      signal: AbortSignal.timeout(Math.max(1, config.timeout)),
      headers: {
        Authorization: `Bearer ${config.webhookToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(
        `[feishu-bot-mention] Webhook failed: ${response.status} ${response.statusText}`,
      );
      console.error("[feishu-bot-mention] Error response:", errorText);
      return false;
    }

    console.log("[feishu-bot-mention] Webhook triggered successfully");
    return true;
  } catch (error) {
    console.error("[feishu-bot-mention] Error calling webhook:", error);
    return false;
  }
}

class MessageQueue {
  private queue: Map<string, PendingMention> = new Map();

  constructor(private readonly queueFile: string) {
    this.load();
  }

  add(mention: PendingMention): boolean {
    const dedupKey = buildPendingMentionDedupKey(mention);
    const existing = this.getAll().find((entry) => buildPendingMentionDedupKey(entry) === dedupKey);
    if (existing) {
      console.warn(
        `[feishu-bot-mention] Duplicate mention ignored for ${mention.targetAgentId} in ${mention.chatId} (message ${mention.messageId}, existing ${existing.id})`,
      );
      return false;
    }
    this.queue.set(mention.id, mention);
    this.save();
    console.log(
      `[feishu-bot-mention] Added to queue: ${mention.id} (${mention.targetBot} in ${mention.chatId})`,
    );
    return true;
  }

  remove(id: string): void {
    this.queue.delete(id);
    this.save();
    console.log(`[feishu-bot-mention] Removed from queue: ${id}`);
  }

  update(mention: PendingMention): void {
    this.queue.set(mention.id, mention);
    this.save();
  }

  getAll(): PendingMention[] {
    return Array.from(this.queue.values());
  }

  getPending(timeout: number): PendingMention[] {
    const now = Date.now();
    return this.getAll().filter((msg) => now - msg.timestamp < timeout);
  }

  getExpired(timeout: number): PendingMention[] {
    const now = Date.now();
    return this.getAll().filter((msg) => now - msg.timestamp >= timeout);
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.queueFile)) {
        return;
      }
      const data = fs.readFileSync(this.queueFile, "utf-8");
      const entries = JSON.parse(data) as Array<[string, PendingMention]>;
      this.queue = new Map(entries);
      console.log(`[feishu-bot-mention] Loaded ${this.queue.size} messages from queue`);
    } catch (error) {
      console.error("[feishu-bot-mention] Failed to load queue:", error);
    }
  }

  private save(): void {
    try {
      const dir = path.dirname(this.queueFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.queueFile, JSON.stringify(Array.from(this.queue.entries()), null, 2));
    } catch (error) {
      console.error("[feishu-bot-mention] Failed to save queue:", error);
    }
  }
}

class PollingProcessor {
  private intervalId: NodeJS.Timeout | null = null;
  private processing = false;

  constructor(
    private readonly queue: MessageQueue,
    private readonly config: BotMentionConfig,
  ) {}

  start(): void {
    if (this.intervalId) {
      console.warn("[feishu-bot-mention] Polling already started");
      return;
    }

    console.log(
      `[feishu-bot-mention] Starting polling (interval: ${this.config.pollingInterval}ms, timeout: ${this.config.timeout}ms)`,
    );

    this.intervalId = setInterval(() => {
      this.process().catch((err) => {
        console.error("[feishu-bot-mention] Polling error:", err);
      });
    }, this.config.pollingInterval);
    this.intervalId.unref?.();
  }

  stop(): void {
    if (!this.intervalId) {
      return;
    }
    clearInterval(this.intervalId);
    this.intervalId = null;
    console.log("[feishu-bot-mention] Polling stopped");
  }

  private async process(): Promise<void> {
    if (this.processing) {
      console.warn("[feishu-bot-mention] Polling tick skipped because processing is still running");
      return;
    }
    this.processing = true;
    try {
      const expired = this.queue.getExpired(this.config.timeout);
      for (const msg of expired) {
        console.warn(
          `[feishu-bot-mention] Message ${msg.id} expired after ${this.config.timeout}ms`,
        );
        this.queue.remove(msg.id);
      }

      const pending = this.queue.getPending(this.config.timeout);
      if (pending.length > 0) {
        console.log(`[feishu-bot-mention] Processing ${pending.length} pending messages`);
      }
      const laneGroups = groupPendingMentionsByLane(pending);
      await runWithConcurrencyLimit(laneGroups, MAX_CONCURRENT_LANES, async (lane) => {
          for (const msg of lane) {
            try {
              const result = await this.processMessage(msg);
              if (result === "retry") {
                break;
              }
            } catch (error) {
              console.error(`[feishu-bot-mention] Error processing message ${msg.id}:`, error);
              break;
            }
          }
        });
    } finally {
      this.processing = false;
    }
  }

  private async processMessage(msg: PendingMention): Promise<ProcessMessageResult> {
    const runtime = getFeishuRuntime();
    const rootConfig = runtime.config.loadConfig() as ClawdbotConfig;
    const feishuConfig = rootConfig.channels?.feishu as FeishuConfig | undefined;

    if (!feishuConfig) {
      console.error("[feishu-bot-mention] Feishu channel not configured");
      this.queue.remove(msg.id);
      return "dropped";
    }

    const account = resolveFeishuRuntimeAccount({
      cfg: rootConfig,
      accountId: msg.accountId ?? null,
    });
    if (!account.enabled || !account.configured || !account.appId || !account.appSecret) {
      console.error(
        `[feishu-bot-mention] Feishu account ${account.accountId} is not enabled or missing credentials`,
      );
      this.queue.remove(msg.id);
      return "dropped";
    }

    const exists = await verifyFeishuMessage(msg.messageId, account.appId, account.appSecret);
    if (!exists) {
      msg.retryCount += 1;
      this.queue.update(msg);
      console.log(
        `[feishu-bot-mention] Message ${msg.messageId} not yet delivered, retry ${msg.retryCount}`,
      );
      return "retry";
    }

    const sessionTarget = await resolveSessionKey(msg.targetAgentId, msg.chatId);
    if (sessionTarget.hasExistingSession) {
      const sessionResult = await triggerExistingSession(
        rootConfig as Record<string, unknown>,
        this.config,
        msg,
        sessionTarget.sessionKey,
      );
      if (sessionResult === "sent") {
        this.queue.remove(msg.id);
        return "completed";
      }
      if (sessionResult === "retry") {
        msg.retryCount += 1;
        this.queue.update(msg);
        console.warn(
          `[feishu-bot-mention] sessions.send retry scheduled for ${msg.id}, retry ${msg.retryCount}`,
        );
        return "retry";
      }
    }

    const success = await triggerWebhook(this.config, msg, sessionTarget.sessionKey);
    if (success) {
      this.queue.remove(msg.id);
      return "completed";
    }

    msg.retryCount += 1;
    this.queue.update(msg);
    console.warn(`[feishu-bot-mention] Webhook failed for ${msg.id}, retry ${msg.retryCount}`);
    return "retry";
  }
}

let messageQueue: MessageQueue | null = null;
let processor: PollingProcessor | null = null;

function resetBotMentionWebhookRegistration(): void {
  processor?.stop();
  processor = null;
  messageQueue = null;
  void sharedGatewayRpcClientManager.stop().catch(() => {});
  getBotMentionEmitter().clear();
}

export function registerBotMentionWebhook(api: { onShutdown?: (callback: () => void) => void }): void {
  const runtime = getFeishuRuntime();
  const rootConfig = runtime.config.loadConfig() as Record<string, unknown> | undefined;
  const config = resolveBotMentionConfig(rootConfig);
  const configuredAgentIds = listConfiguredAgentIds(rootConfig);
  const defaultAgentId = resolveDefaultAgentId(rootConfig);

  resetBotMentionWebhookRegistration();

  if (!config.enabled) {
    console.log("[feishu-bot-mention] Bot mention webhook disabled");
    return;
  }

  if (!config.webhookToken) {
    console.error(
      "[feishu-bot-mention] Missing webhook token; set channels.feishu.botMentionWebhook.webhookToken or hooks.token",
    );
    return;
  }

  console.log("[feishu-bot-mention] Registering bot mention webhook...");
  messageQueue = new MessageQueue(config.queueFile);
  processor = new PollingProcessor(messageQueue, config);
  processor.start();

  const emitter = getBotMentionEmitter();
  emitter.on(async (event) => {
    const mentionedBots = extractMentionedBots(event.content);
    if (mentionedBots.length === 0) {
      return;
    }

    const chatId = normalizeChatId(event.chatId) ?? normalizeChatId(event.to);
    if (!chatId) {
      console.error(
        `[feishu-bot-mention] Unable to normalize chat target for mention event: ${event.to}`,
      );
      return;
    }
    const text = stripMentions(event.content);

    for (const botName of mentionedBots) {
      const targetAgentId = resolveBotMentionAgentId(config.botMapping, botName);
      if (configuredAgentIds.size > 0 && !configuredAgentIds.has(targetAgentId)) {
        console.warn(
          `[feishu-bot-mention] Target agent ${targetAgentId} is not defined in agents.list; OpenClaw will fall back to ${defaultAgentId ?? "the default agent"}`,
        );
      }
      messageQueue?.add({
        id: randomUUID(),
        chatId,
        messageId: event.messageId,
        targetBot: botName,
        targetAgentId,
        text,
        rawText: event.content,
        timestamp: Date.now(),
        retryCount: 0,
        accountId: event.accountId,
      });
    }
  });

  api.onShutdown?.(() => {
    resetBotMentionWebhookRegistration();
  });

  console.log("[feishu-bot-mention] Bot mention webhook registered successfully");
}

export const __testing = {
  buildPendingMentionDedupKey,
  buildPendingMentionLaneKey,
  buildSessionRpcIdempotencyKey,
  groupPendingMentionsByLane,
  buildGatewayRpcConfigKey,
  resolveGatewayRpcConfig,
  resolveGatewayMethodScopesBundlePathFromMainScript,
  createMessageQueue(queueFile: string) {
    return new MessageQueue(queueFile);
  },
  resetBotMentionWebhookForTests() {
    resetBotMentionWebhookRegistration();
  },
};
