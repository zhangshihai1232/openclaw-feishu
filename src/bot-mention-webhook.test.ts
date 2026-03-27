import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadConfigMock = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/config-runtime", () => ({
  coerceSecretRef: vi.fn(() => null),
}));

vi.mock("./secret-input.js", () => ({
  normalizeSecretInputString: (value: unknown) =>
    typeof value === "string" ? value.trim() || undefined : undefined,
}));

vi.mock("./runtime.js", () => ({
  getFeishuRuntime: () => ({
    config: {
      loadConfig: loadConfigMock,
    },
  }),
}));

vi.mock("./accounts.js", () => ({
  resolveFeishuRuntimeAccount: vi.fn(),
}));

vi.mock("./bot-mention-targets.js", () => ({
  resolveBotMentionAgentId: (botMapping: Record<string, string> | undefined, alias: string) =>
    botMapping?.[alias] ?? alias,
}));

import { __testing, registerBotMentionWebhook } from "./bot-mention-webhook.js";

function createEnabledConfig(queueFile: string) {
  return {
    hooks: {
      token: "test-token",
      path: "/hooks",
    },
    gateway: {
      port: 18789,
      auth: {
        token: "gateway-token",
      },
    },
    channels: {
      feishu: {
        botMentionWebhook: {
          enabled: true,
          queueFile,
          pollingIntervalMs: 5000,
          timeoutMs: 30000,
          botMapping: {
            "m-2": "m-2",
          },
        },
      },
    },
  };
}

async function createQueueFilePath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feishu-bot-mention-"));
  return path.join(dir, "queue.json");
}

describe("bot mention webhook", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    delete process.env.OPENCLAW_GATEWAY_METHOD_SCOPES_BUNDLE;
  });

  afterEach(async () => {
    __testing.resetBotMentionWebhookForTests();
    vi.useRealTimers();
    delete process.env.OPENCLAW_GATEWAY_METHOD_SCOPES_BUNDLE;
  });

  it("keeps only one active polling timer across repeated registrations", async () => {
    const queueFile = await createQueueFilePath();
    loadConfigMock.mockReturnValue(createEnabledConfig(queueFile));

    registerBotMentionWebhook({});
    expect(vi.getTimerCount()).toBe(1);

    registerBotMentionWebhook({});
    expect(vi.getTimerCount()).toBe(1);
  });

  it("deduplicates queue entries by messageId, chatId, and targetAgentId", async () => {
    const queueFile = await createQueueFilePath();
    const queue = __testing.createMessageQueue(queueFile);

    const first = queue.add({
      id: "first",
      chatId: "chat:oc_group_1",
      messageId: "om_message_1",
      targetBot: "m-2",
      targetAgentId: "m-2",
      text: "hello",
      rawText: "@m-2 hello",
      timestamp: Date.now(),
      retryCount: 0,
      accountId: "m-1",
    });

    const duplicate = queue.add({
      id: "second",
      chatId: "oc_group_1",
      messageId: "om_message_1",
      targetBot: "m-2",
      targetAgentId: "M-2",
      text: "hello",
      rawText: "@m-2 hello",
      timestamp: Date.now(),
      retryCount: 0,
      accountId: "m-1",
    });

    expect(first).toBe(true);
    expect(duplicate).toBe(false);
    expect(queue.getAll()).toHaveLength(1);
    expect(queue.getAll()[0]).toMatchObject({
      id: "first",
      messageId: "om_message_1",
      targetAgentId: "m-2",
    });
  });

  it("builds the same dedup key for normalized chat ids and agent ids", () => {
    expect(
      __testing.buildPendingMentionDedupKey({
        messageId: "om_message_1",
        chatId: "chat:oc_group_1",
        targetAgentId: "M-2",
      }),
    ).toBe(
      __testing.buildPendingMentionDedupKey({
        messageId: "om_message_1",
        chatId: "oc_group_1",
        targetAgentId: "m-2",
        }),
    );
  });

  it("builds the same session RPC idempotency key for normalized chat ids and agent ids", () => {
    expect(
      __testing.buildSessionRpcIdempotencyKey({
        messageId: "om_message_1",
        chatId: "chat:oc_group_1",
        targetAgentId: "M-2",
      }),
    ).toBe(
      __testing.buildSessionRpcIdempotencyKey({
        messageId: "om_message_1",
        chatId: "oc_group_1",
        targetAgentId: "m-2",
      }),
    );
  });

  it("builds the same lane key for normalized chat ids and agent ids", () => {
    expect(
      __testing.buildPendingMentionLaneKey({
        chatId: "chat:oc_group_1",
        targetAgentId: "M-2",
        accountId: "M-1",
      }),
    ).toBe(
      __testing.buildPendingMentionLaneKey({
        chatId: "oc_group_1",
        targetAgentId: "m-2",
        accountId: "m-1",
      }),
    );
  });

  it("distinguishes lane keys by account id", () => {
    expect(
      __testing.buildPendingMentionLaneKey({
        chatId: "oc_group_1",
        targetAgentId: "m-2",
        accountId: "m-1",
      }),
    ).not.toBe(
      __testing.buildPendingMentionLaneKey({
        chatId: "oc_group_1",
        targetAgentId: "m-2",
        accountId: "m-9",
      }),
    );
  });

  it("groups pending mentions by logical session lane while preserving per-lane order", () => {
    const lanes = __testing.groupPendingMentionsByLane([
      {
        id: "lane-a-1",
        chatId: "chat:oc_group_1",
        messageId: "om_message_1",
        targetBot: "m-2",
        targetAgentId: "m-2",
        text: "hello-1",
        rawText: "@m-2 hello-1",
        timestamp: 1,
        retryCount: 0,
        accountId: "m-1",
      },
      {
        id: "lane-b-1",
        chatId: "oc_group_2",
        messageId: "om_message_2",
        targetBot: "m-3",
        targetAgentId: "m-3",
        text: "hello-2",
        rawText: "@m-3 hello-2",
        timestamp: 2,
        retryCount: 0,
        accountId: "m-1",
      },
      {
        id: "lane-a-2",
        chatId: "oc_group_1",
        messageId: "om_message_3",
        targetBot: "m-2",
        targetAgentId: "M-2",
        text: "hello-3",
        rawText: "@m-2 hello-3",
        timestamp: 3,
        retryCount: 0,
        accountId: "m-1",
      },
      {
        id: "lane-c-1",
        chatId: "oc_group_1",
        messageId: "om_message_4",
        targetBot: "m-2",
        targetAgentId: "m-2",
        text: "hello-4",
        rawText: "@m-2 hello-4",
        timestamp: 4,
        retryCount: 0,
        accountId: "m-9",
      },
    ]);

    expect(lanes).toHaveLength(3);
    expect(lanes[0].map((entry) => entry.id)).toEqual(["lane-a-1", "lane-a-2"]);
    expect(lanes[1].map((entry) => entry.id)).toEqual(["lane-b-1"]);
    expect(lanes[2].map((entry) => entry.id)).toEqual(["lane-c-1"]);
  });

  it("derives gateway RPC config from local gateway auth token and port", async () => {
    const queueFile = await createQueueFilePath();
    const fakeBundlePath = path.join(path.dirname(queueFile), "method-scopes-test.js");
    await fs.writeFile(fakeBundlePath, "export const noop = true;\n", "utf8");
    process.env.OPENCLAW_GATEWAY_METHOD_SCOPES_BUNDLE = fakeBundlePath;

    expect(__testing.resolveGatewayRpcConfig(createEnabledConfig(queueFile), 12345)).toMatchObject({
      url: "ws://127.0.0.1:18789",
      token: "gateway-token",
      requestTimeout: 12345,
      bundlePath: fakeBundlePath,
    });
  });

  it("builds a stable gateway RPC config key", async () => {
    const queueFile = await createQueueFilePath();
    const fakeBundlePath = path.join(path.dirname(queueFile), "method-scopes-test.js");
    await fs.writeFile(fakeBundlePath, "export const noop = true;\n", "utf8");
    process.env.OPENCLAW_GATEWAY_METHOD_SCOPES_BUNDLE = fakeBundlePath;
    const config = __testing.resolveGatewayRpcConfig(createEnabledConfig(queueFile), 12345);
    expect(config).not.toBeNull();
    expect(__testing.buildGatewayRpcConfigKey(config!)).toBe(
      __testing.buildGatewayRpcConfigKey({
        ...config!,
      }),
    );
  });

  it("resolves the method-scopes bundle from the realpath of the openclaw bin wrapper", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-bin-wrapper-"));
    const binDir = path.join(rootDir, "bin");
    const pkgDir = path.join(rootDir, "lib", "node_modules", "openclaw");
    const distDir = path.join(pkgDir, "dist");
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(distDir, { recursive: true });
    const targetScript = path.join(pkgDir, "openclaw.mjs");
    const bundlePath = path.join(distDir, "method-scopes-test.js");
    const binPath = path.join(binDir, "openclaw");
    await fs.writeFile(targetScript, "export {};\n", "utf8");
    await fs.writeFile(bundlePath, "export const noop = true;\n", "utf8");
    await fs.symlink(targetScript, binPath);

    expect(await fs.realpath(__testing.resolveGatewayMethodScopesBundlePathFromMainScript(binPath)!)).toBe(
      await fs.realpath(bundlePath),
    );
  });
});
