import { escapeRegExp, formatMentionForCard, formatMentionForText, type MentionTarget } from "./mention.js";
import type { BotMentionMappingValue } from "./types.js";

type MentionRenderMode = "text" | "card";

type ResolvedBotMentionTarget = {
  alias: string;
  agentId: string;
  mentionTarget?: MentionTarget;
};

function normalizeAlias(alias: string): string {
  return alias.trim().toLowerCase();
}

function resolveBotMentionMappingEntry(
  botMapping: Record<string, BotMentionMappingValue>,
  alias: string,
): [string, BotMentionMappingValue] | null {
  const direct = botMapping[alias];
  if (direct !== undefined) {
    return [alias, direct];
  }
  const normalized = normalizeAlias(alias);
  for (const [candidate, value] of Object.entries(botMapping)) {
    if (normalizeAlias(candidate) === normalized) {
      return [candidate, value];
    }
  }
  return null;
}

function resolveBotMentionTarget(
  alias: string,
  value: BotMentionMappingValue | undefined,
): ResolvedBotMentionTarget {
  if (typeof value === "string" || value === undefined) {
    return {
      alias,
      agentId: value || alias,
    };
  }
  const displayName = value.name?.trim() || alias;
  return {
    alias,
    agentId: value.agentId,
    mentionTarget: value.openId
      ? {
          openId: value.openId,
          name: displayName,
          key: `@${alias}`,
        }
      : undefined,
  };
}

function renderMentionTarget(target: MentionTarget, mode: MentionRenderMode): string {
  return mode === "card" ? formatMentionForCard(target) : formatMentionForText(target);
}

export function resolveBotMentionAgentId(
  botMapping: Record<string, BotMentionMappingValue>,
  alias: string,
): string {
  const entry = resolveBotMentionMappingEntry(botMapping, alias);
  if (!entry) {
    return alias;
  }
  return resolveBotMentionTarget(entry[0], entry[1]).agentId;
}

export function rewriteBotAliasMentions(params: {
  text: string;
  botMapping: Record<string, BotMentionMappingValue> | undefined;
  mode: MentionRenderMode;
}): string {
  const { text, botMapping, mode } = params;
  if (!botMapping || Object.keys(botMapping).length === 0) {
    return text;
  }

  let rewritten = text;
  const suffixPattern = String.raw`(?=$|[\s,.;:!?，。；：！？、)\]}>"'])`;
  const mentionEntries = Object.entries(botMapping)
    .map(([alias, value]) => resolveBotMentionTarget(alias, value))
    .filter((entry) => entry.mentionTarget)
    .sort((a, b) => b.alias.length - a.alias.length);

  for (const entry of mentionEntries) {
    const mentionMarkup = renderMentionTarget(entry.mentionTarget!, mode);
    const patterns = [
      new RegExp(`@机器人${escapeRegExp(entry.alias)}${suffixPattern}`, "giu"),
      new RegExp(`@${escapeRegExp(entry.alias)}${suffixPattern}`, "giu"),
    ];
    for (const pattern of patterns) {
      rewritten = rewritten.replace(pattern, mentionMarkup);
    }
  }

  return rewritten;
}
