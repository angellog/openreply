/**
 * The service API's Command Center half (KickShot Studio, 2026-12-07).
 *
 *   GET  /api/service/v1/inbox?since=&limit=     DMs + comments on every connected page, and WhatsApp chats
 *   POST /api/service/v1/inbox/reply             { instagramUsername, contactId, text } — a DM inside Meta's 24 h window
 *   GET  /api/service/v1/auto-replies            every account's away message (or null)
 *   PUT  /api/service/v1/auto-replies            { instagramUsername, isActive, message, cooldownHours?, skipWhenRelayed? }
 *   GET  /api/service/v1/insights?days=7         followers, reach, profile views, posts, DMs, clicks, leads per page
 *
 * WhatsApp chats are read-only here on purpose: the OpenWA number is back-office
 * and never messages a customer (FeetBit's rule: customers only ever see the
 * official number). KickShot opens wa.me from the official phone instead.
 */

import { z } from "zod";
import { prisma } from "@/lib/db/client";
import {
  getAccountTotals,
  getMessagingUserProfile,
  getUserInfo,
  getUserMedia,
  MetaApiError,
  sendDirectMessage,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { recordOutboundDm } from "@/lib/inbox/record";
import {
  isAccountConnected,
  normalizeUsername,
  resolveConnectedAccount,
  ServiceCampaignError,
} from "@/lib/service/campaigns";
import { isRelayedAccount } from "@/lib/autoreply/away";

const DAY = 86_400_000;

// ─── Inbox ──────────────────────────────────────────────────────────────────

export async function listInbox(workspaceId: string, o: { since?: Date; limit?: number; resolveNames?: boolean } = {}) {
  const since = o.since ?? new Date(Date.now() - 14 * DAY);
  const limit = Math.min(1000, Math.max(1, o.limit ?? 400));
  const items = await prisma.inboxItem.findMany({
    where: { workspaceId, occurredAt: { gte: since } },
    orderBy: { occurredAt: "desc" },
    take: limit,
    include: { instagramAccount: { select: { id: true, username: true, instagramId: true, accessToken: true, tokenExpiresAt: true } } },
  });

  // DMs arrive with an id only. Look up to 25 unknown names per call and keep them,
  // so the inbox fills in over a few refreshes without a burst of Graph calls.
  if (o.resolveNames !== false) {
    const unknown = new Map<string, (typeof items)[number]>();
    for (const i of items) if (!i.contactUsername && !unknown.has(`${i.instagramAccountId}:${i.contactId}`)) unknown.set(`${i.instagramAccountId}:${i.contactId}`, i);
    const known = await prisma.inboxItem.findMany({
      where: { workspaceId, contactId: { in: [...new Set([...unknown.values()].map((i) => i.contactId))] }, contactUsername: { not: null } },
      select: { instagramAccountId: true, contactId: true, contactUsername: true },
      distinct: ["instagramAccountId", "contactId"],
    });
    const names = new Map(known.map((k) => [`${k.instagramAccountId}:${k.contactId}`, k.contactUsername]));
    let lookups = 0;
    for (const [key, i] of unknown) {
      if (names.has(key)) continue;
      if (lookups >= 25 || !isAccountConnected(i.instagramAccount)) continue;
      lookups++;
      let token: string;
      try {
        token = decryptToken(i.instagramAccount.accessToken);
      } catch {
        continue;
      }
      const profile = await getMessagingUserProfile(token, i.contactId);
      if (profile?.username) {
        names.set(key, profile.username);
        await prisma.inboxItem.updateMany({
          where: { instagramAccountId: i.instagramAccountId, contactId: i.contactId, contactUsername: null },
          data: { contactUsername: profile.username },
        });
      }
    }
    for (const i of items) if (!i.contactUsername) i.contactUsername = names.get(`${i.instagramAccountId}:${i.contactId}`) ?? null;
  }

  const leads = await prisma.whatsAppLead.findMany({
    where: { workspaceId, OR: [{ lastInboundAt: { gte: since } }, { createdAt: { gte: since } }] },
    orderBy: { updatedAt: "desc" },
    take: 200,
    include: {
      automation: { select: { name: true, externalRef: true } },
      instagramAccount: { select: { username: true } },
      messages: { orderBy: { createdAt: "desc" }, take: 6, select: { direction: true, body: true, createdAt: true } },
    },
  });

  return {
    items: items.map((i) => ({
      id: i.id,
      account: i.instagramAccount.username,
      kind: i.kind,
      direction: i.direction,
      externalId: i.externalId,
      contact: { id: i.contactId, username: i.contactUsername },
      text: i.text,
      mediaId: i.mediaId,
      hasAttachment: i.hasAttachment,
      at: i.occurredAt.toISOString(),
    })),
    whatsapp: leads.map((l) => ({
      id: l.id,
      chatId: l.chatId,
      phone: l.phone,
      displayName: l.displayName,
      sessionId: l.sessionId,
      refSlug: l.refSlug,
      campaign: l.automation ? { name: l.automation.name, externalRef: l.automation.externalRef } : null,
      account: l.instagramAccount?.username ?? null,
      lastInboundAt: l.lastInboundAt?.toISOString() ?? null,
      lastOutboundAt: l.lastOutboundAt?.toISOString() ?? null,
      createdAt: l.createdAt.toISOString(),
      messages: l.messages.map((m) => ({ direction: m.direction, body: m.body, at: m.createdAt.toISOString() })),
    })),
    since: since.toISOString(),
  };
}

export const replySchema = z.object({
  instagramUsername: z.string().trim().min(1).max(60),
  contactId: z.string().trim().regex(/^\d{5,30}$/, "an Instagram-scoped id"),
  text: z.string().trim().min(1).max(1000),
});

export async function replyInbox(workspaceId: string, input: z.infer<typeof replySchema>) {
  const account = await resolveConnectedAccount(workspaceId, input.instagramUsername);
  // Only to someone who has written to this page: the inbox answers, it never cold-DMs.
  const wrote = await prisma.inboxItem.findFirst({
    where: { instagramAccountId: account.id, contactId: input.contactId, direction: "INBOUND", kind: "DM" },
    orderBy: { occurredAt: "desc" },
    select: { occurredAt: true },
  });
  if (!wrote) {
    throw new ServiceCampaignError(422, "NO_CONVERSATION", `@${account.username} has no DM from this person to answer.`);
  }
  if (Date.now() - wrote.occurredAt.getTime() > DAY) {
    throw new ServiceCampaignError(422, "WINDOW_CLOSED", "Their last DM is over 24 hours old, so Instagram won't deliver a reply. Answer from the app.", {
      lastInboundAt: wrote.occurredAt.toISOString(),
    });
  }
  let token: string;
  try {
    token = decryptToken(account.accessToken);
  } catch {
    throw new ServiceCampaignError(503, "TOKEN_UNREADABLE", "The account's token can't be decrypted; reconnect it in OpenReply.");
  }
  try {
    const sent = await sendDirectMessage(token, account.instagramId, input.contactId, input.text);
    await recordOutboundDm({ workspaceId, instagramAccountId: account.id, messageId: sent.message_id, contactId: input.contactId, text: input.text });
    return { messageId: sent.message_id, sentAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof MetaApiError) throw new ServiceCampaignError(502, "META_REJECTED", `Instagram refused the message: ${error.message}`);
    throw error;
  }
}

// ─── Away messages ──────────────────────────────────────────────────────────

export const autoReplySchema = z.object({
  instagramUsername: z.string().trim().min(1).max(60),
  isActive: z.boolean(),
  message: z.string().trim().min(1).max(1000),
  cooldownHours: z.number().int().min(1).max(24 * 30).default(24),
  skipWhenRelayed: z.boolean().default(true),
  updatedBy: z.string().max(60).optional(),
});

function ruleView(a: { username: string; instagramId: string; autoReplyRule: { isActive: boolean; message: string; cooldownHours: number; skipWhenRelayed: boolean; updatedAt: Date; updatedBy: string | null } | null }, sent7d = 0) {
  return {
    instagramUsername: a.username,
    relayedToAgent: isRelayedAccount(a.instagramId),
    rule: a.autoReplyRule
      ? {
          isActive: a.autoReplyRule.isActive,
          message: a.autoReplyRule.message,
          cooldownHours: a.autoReplyRule.cooldownHours,
          skipWhenRelayed: a.autoReplyRule.skipWhenRelayed,
          updatedAt: a.autoReplyRule.updatedAt.toISOString(),
          updatedBy: a.autoReplyRule.updatedBy,
        }
      : null,
    sent7d,
  };
}

export async function listAutoReplies(workspaceId: string) {
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId },
    orderBy: { connectedAt: "asc" },
    select: { id: true, username: true, instagramId: true, autoReplyRule: true },
  });
  const since = new Date(Date.now() - 7 * DAY);
  const counts = await prisma.autoReplyLog.groupBy({
    by: ["ruleId"],
    where: { status: "SENT", createdAt: { gte: since }, rule: { workspaceId } },
    _count: { _all: true },
  });
  const byRule = new Map(counts.map((c) => [c.ruleId, c._count._all]));
  return accounts.map((a) => ruleView(a, a.autoReplyRule ? byRule.get(a.autoReplyRule.id) ?? 0 : 0));
}

export async function putAutoReply(workspaceId: string, input: z.infer<typeof autoReplySchema>) {
  const wanted = normalizeUsername(input.instagramUsername);
  const account = (await prisma.instagramAccount.findMany({ where: { workspaceId }, select: { id: true, username: true, instagramId: true } })).find(
    (a) => normalizeUsername(a.username) === wanted
  );
  if (!account) throw new ServiceCampaignError(422, "UNKNOWN_ACCOUNT", `No Instagram account @${wanted} in this workspace.`);
  const data = {
    isActive: input.isActive,
    message: input.message,
    cooldownHours: input.cooldownHours,
    skipWhenRelayed: input.skipWhenRelayed,
    updatedBy: input.updatedBy ?? "kickshot",
  };
  const rule = await prisma.autoReplyRule.upsert({
    where: { instagramAccountId: account.id },
    create: { workspaceId, instagramAccountId: account.id, ...data },
    update: data,
  });
  return ruleView({ ...account, autoReplyRule: rule });
}

// ─── Insights ───────────────────────────────────────────────────────────────

export async function accountInsights(workspaceId: string, days = 7) {
  const span = Math.min(30, Math.max(1, days));
  const since = new Date(Date.now() - span * DAY);
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId },
    orderBy: { connectedAt: "asc" },
    select: { id: true, username: true, instagramId: true, accessToken: true, tokenExpiresAt: true },
  });

  const [inbox, dms, clicks, leads, aways] = await Promise.all([
    prisma.inboxItem.groupBy({ by: ["instagramAccountId", "kind", "direction"], where: { workspaceId, occurredAt: { gte: since } }, _count: { _all: true } }),
    prisma.dmLog.groupBy({ by: ["instagramAccountId"], where: { workspaceId, status: "SENT", dmSentAt: { gte: since } }, _count: { _all: true } }),
    prisma.linkClick.groupBy({ by: ["instagramAccountId"], where: { workspaceId, createdAt: { gte: since } }, _count: { _all: true } }),
    prisma.whatsAppLead.groupBy({ by: ["instagramAccountId"], where: { workspaceId, createdAt: { gte: since } }, _count: { _all: true } }),
    prisma.autoReplyLog.groupBy({ by: ["ruleId"], where: { status: "SENT", createdAt: { gte: since }, rule: { workspaceId } }, _count: { _all: true } }),
  ]);
  const rules = await prisma.autoReplyRule.findMany({ where: { workspaceId }, select: { id: true, instagramAccountId: true } });
  const awayBy = new Map(rules.map((r) => [r.instagramAccountId, aways.find((a) => a.ruleId === r.id)?._count._all ?? 0]));
  const count = (rows: Array<{ instagramAccountId: string | null; _count: { _all: number } }>, id: string) =>
    rows.filter((r) => r.instagramAccountId === id).reduce((n, r) => n + r._count._all, 0);
  const inboxCount = (id: string, kind: "DM" | "COMMENT", direction: "INBOUND" | "OUTBOUND") =>
    inbox.find((r) => r.instagramAccountId === id && r.kind === kind && r.direction === direction)?._count._all ?? 0;

  return Promise.all(
    accounts.map(async (a) => {
      const snapshots = await prisma.followerSnapshot.findMany({
        where: { instagramAccountId: a.id },
        orderBy: { date: "desc" },
        take: span + 1,
        select: { date: true, followersCount: true },
      });
      const connected = isAccountConnected(a);
      let live: { followers: number | null; totals: Awaited<ReturnType<typeof getAccountTotals>> | null; recent: Array<{ id: string; permalink: string; caption: string; likes: number | null; comments: number | null; at: string; type: string }> } = {
        followers: null,
        totals: null,
        recent: [],
      };
      let problem: string | null = connected ? null : "token expired: reconnect in OpenReply";
      if (connected) {
        try {
          const token = decryptToken(a.accessToken);
          const [info, totals, media] = await Promise.all([
            getUserInfo(token).catch(() => null),
            getAccountTotals(token, a.instagramId, span),
            getUserMedia(token, 12).catch(() => []),
          ]);
          live = {
            followers: info?.followers_count ?? null,
            totals,
            recent: media.map((m) => ({
              id: m.id,
              permalink: m.permalink ?? "",
              caption: (m.caption ?? "").slice(0, 140),
              likes: m.like_count ?? null,
              comments: m.comments_count ?? null,
              at: m.timestamp ?? "",
              type: m.media_product_type ?? m.media_type ?? "",
            })),
          };
        } catch (error) {
          problem = error instanceof Error ? error.message : String(error);
        }
      }
      const newest = snapshots[0]?.followersCount ?? null;
      const oldest = snapshots.length > 1 ? snapshots[snapshots.length - 1].followersCount : null;
      const followers = live.followers ?? newest;
      const inWindow = live.recent.filter((m) => m.at && Date.parse(m.at) >= since.getTime());
      return {
        instagramUsername: a.username,
        connected,
        problem,
        followers,
        followersDelta: followers !== null && oldest !== null ? followers - oldest : null,
        reach: live.totals?.reach ?? null,
        profileViews: live.totals?.profileViews ?? null,
        accountsEngaged: live.totals?.accountsEngaged ?? null,
        totalInteractions: live.totals?.totalInteractions ?? null,
        posts: inWindow.length,
        likes: inWindow.reduce((n, m) => n + (m.likes ?? 0), 0),
        comments: inWindow.reduce((n, m) => n + (m.comments ?? 0), 0),
        recent: live.recent.slice(0, 6),
        dmsIn: inboxCount(a.id, "DM", "INBOUND"),
        dmsOut: inboxCount(a.id, "DM", "OUTBOUND"),
        commentsIn: inboxCount(a.id, "COMMENT", "INBOUND"),
        campaignDms: count(dms, a.id),
        linkClicks: count(clicks, a.id),
        whatsappLeads: count(leads, a.id),
        awayReplies: awayBy.get(a.id) ?? 0,
      };
    })
  ).then((pages) => ({ days: span, since: since.toISOString(), pages }));
}
