/**
 * The away message (KickShot Command Center, 2026-12-07).
 *
 * FeetBit's pages are storefronts, not chat desks: a buyer who DMs a page gets
 * FeetBit's real contact ways (the official WhatsApp, the main DM handle) and a
 * plain note that nobody answers in that DM. One rule per account, edited from
 * KickShot's Automations tab through the service API, and OFF until switched on.
 *
 * It fires only when:
 *   - the rule is on,
 *   - no keyword campaign answered this same message (a campaign's reply wins),
 *   - the account isn't relayed to the AI agent (the agent answers those DMs)
 *     unless the rule says to answer anyway,
 *   - this person hasn't had it within the cooldown (default 24 h).
 *
 * Exactly once per inbound message: a log row keyed (rule, message id) is
 * written BEFORE sending, so a retried or duplicated job finds it and stops.
 * A DM is only possible inside Meta's 24-hour window, which an inbound DM opens.
 */

import { prisma } from "@/lib/db/client";
import { getAgentRelayConfig } from "@/lib/agent-relay";
import { sendDirectMessage } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { recordOutboundDm } from "@/lib/inbox/record";

export type AwayDecision = "send" | "inactive" | "campaign" | "relayed" | "cooldown" | "empty";

export function decideAway(o: {
  rule: { isActive: boolean; message: string; cooldownHours: number; skipWhenRelayed: boolean } | null;
  campaignAnswered: boolean;
  accountRelayed: boolean;
  lastSentAt: Date | null;
  now?: Date;
}): AwayDecision {
  const { rule } = o;
  if (!rule || !rule.isActive) return "inactive";
  if (!rule.message.trim()) return "empty";
  if (o.campaignAnswered) return "campaign";
  if (o.accountRelayed && rule.skipWhenRelayed) return "relayed";
  const now = (o.now ?? new Date()).getTime();
  const cooldownMs = Math.max(0, rule.cooldownHours) * 3600_000;
  if (o.lastSentAt && now - o.lastSentAt.getTime() < cooldownMs) return "cooldown";
  return "send";
}

export function isRelayedAccount(instagramId: string, env: Record<string, string | undefined> = process.env): boolean {
  const cfg = getAgentRelayConfig(env);
  return Boolean(cfg && (!cfg.accountIds || cfg.accountIds.has(instagramId)));
}

export async function processAwayMessage(o: {
  instagramAccountId: string; // Meta's id (entry.id)
  messageId: string;
  senderId: string;
  campaignAnswered: boolean;
}): Promise<AwayDecision> {
  const rule = await prisma.autoReplyRule.findFirst({
    where: { instagramAccount: { instagramId: o.instagramAccountId } },
    include: { instagramAccount: { select: { id: true, instagramId: true, accessToken: true, workspaceId: true } } },
  });
  const last = rule
    ? await prisma.autoReplyLog.findFirst({
        where: { ruleId: rule.id, contactId: o.senderId, status: "SENT" },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      })
    : null;
  const decision = decideAway({
    rule,
    campaignAnswered: o.campaignAnswered,
    accountRelayed: isRelayedAccount(o.instagramAccountId),
    lastSentAt: last?.createdAt ?? null,
  });
  if (decision !== "send" || !rule) return decision;

  // Claim this message first; a duplicate job hits the unique key and stops here.
  try {
    await prisma.autoReplyLog.create({
      data: { ruleId: rule.id, contactId: o.senderId, messageId: o.messageId, status: "SENDING" },
    });
  } catch {
    return "cooldown";
  }

  try {
    const token = decryptToken(rule.instagramAccount.accessToken);
    const sent = await sendDirectMessage(token, rule.instagramAccount.instagramId, o.senderId, rule.message);
    await prisma.autoReplyLog.update({
      where: { ruleId_messageId: { ruleId: rule.id, messageId: o.messageId } },
      data: { status: "SENT" },
    });
    await recordOutboundDm({
      workspaceId: rule.instagramAccount.workspaceId,
      instagramAccountId: rule.instagramAccount.id,
      messageId: sent.message_id,
      contactId: o.senderId,
      text: rule.message,
    }).catch(() => undefined);
    return "send";
  } catch (error) {
    await prisma.autoReplyLog
      .update({
        where: { ruleId_messageId: { ruleId: rule.id, messageId: o.messageId } },
        data: { status: "FAILED", error: (error instanceof Error ? error.message : String(error)).slice(0, 500) },
      })
      .catch(() => undefined);
    // Not rethrown: retrying the whole message job would re-run campaigns too.
    return "send";
  }
}
