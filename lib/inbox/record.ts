/**
 * The stored inbox for KickShot's Command Center.
 *
 * Meta pushes each DM and comment once, to /api/webhook. Everything that
 * arrives for a connected account is kept as an InboxItem so KickShot can show
 * one inbox over every page without asking Meta account by account:
 *
 *   - inbound DMs (story replies arrive as DMs too), with an attachment flag
 *   - the account's own DM echoes, as OUTBOUND, so the inbox can tell a thread
 *     someone already answered from the phone from one still waiting
 *   - comments by other people (the account's own comments and replies are skipped)
 *
 * The parser is pure; recordInboxItems maps Meta's account ids to ours and
 * inserts with skipDuplicates, so a redelivered webhook is a no-op. Recording
 * never blocks the webhook: callers run it after the response and swallow errors.
 */

import { prisma } from "@/lib/db/client";

export interface ParsedInboxItem {
  /** Meta's id of the connected account (entry.id). */
  instagramId: string;
  kind: "DM" | "COMMENT";
  direction: "INBOUND" | "OUTBOUND";
  externalId: string;
  contactId: string;
  contactUsername: string | null;
  text: string;
  mediaId: string | null;
  hasAttachment: boolean;
  occurredAt: Date;
}

interface Payload {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    changes?: Array<{
      field?: string;
      value?: {
        id?: string;
        comment_id?: string;
        text?: string;
        from?: { id?: string; username?: string };
        media?: { id?: string };
        media_id?: string;
      };
    }>;
    messaging?: Array<{
      sender?: { id?: string };
      recipient?: { id?: string };
      timestamp?: number;
      message?: {
        mid?: string;
        text?: string;
        is_echo?: boolean;
        is_deleted?: boolean;
        is_unsupported?: boolean;
        attachments?: Array<{ type?: string }>;
      };
    }>;
  }>;
}

const MAX_TEXT = 4000;
const when = (ms?: number) => (ms && Number.isFinite(ms) ? new Date(ms > 1e12 ? ms : ms * 1000) : new Date());

export function parseInboxItems(payload: unknown): ParsedInboxItem[] {
  const p = payload as Payload;
  if (!p || p.object !== "instagram") return [];
  const out: ParsedInboxItem[] = [];
  for (const entry of p.entry ?? []) {
    const account = entry.id;
    if (!account) continue;

    for (const m of entry.messaging ?? []) {
      const msg = m.message;
      if (!msg?.mid || msg.is_deleted || msg.is_unsupported) continue;
      const echo: boolean = Boolean(msg.is_echo) || m.sender?.id === account;
      const contactId: string | undefined = echo ? m.recipient?.id : m.sender?.id;
      if (!contactId || contactId === account) continue;
      const attachments = msg.attachments ?? [];
      const text = (msg.text ?? "").slice(0, MAX_TEXT);
      if (!text && !attachments.length) continue;
      out.push({
        instagramId: account,
        kind: "DM",
        direction: echo ? "OUTBOUND" : "INBOUND",
        externalId: msg.mid,
        contactId,
        contactUsername: null,
        text: text || `[${attachments[0]?.type ?? "attachment"}]`,
        mediaId: null,
        hasAttachment: attachments.length > 0,
        occurredAt: when(m.timestamp),
      });
    }

    for (const change of entry.changes ?? []) {
      if (change.field !== "comments") continue;
      const v = change.value;
      const id = v?.id ?? v?.comment_id;
      const from = v?.from?.id;
      if (!id || !from || from === account) continue;
      out.push({
        instagramId: account,
        kind: "COMMENT",
        direction: "INBOUND",
        externalId: id,
        contactId: from,
        contactUsername: v?.from?.username ?? null,
        text: (v?.text ?? "").slice(0, MAX_TEXT),
        mediaId: v?.media?.id ?? v?.media_id ?? null,
        hasAttachment: false,
        occurredAt: when(entry.time),
      });
    }
  }
  return out;
}

/** Store what the payload carries for connected accounts. Returns how many rows were new. */
export async function recordInboxItems(payload: unknown): Promise<number> {
  const items = parseInboxItems(payload);
  if (!items.length) return 0;
  const accounts = await prisma.instagramAccount.findMany({
    where: { instagramId: { in: [...new Set(items.map((i) => i.instagramId))] } },
    select: { id: true, instagramId: true, workspaceId: true },
  });
  const byIg = new Map(accounts.map((a) => [a.instagramId, a]));
  const data = items.flatMap((i) => {
    const a = byIg.get(i.instagramId);
    if (!a) return [];
    return [
      {
        workspaceId: a.workspaceId,
        instagramAccountId: a.id,
        kind: i.kind,
        direction: i.direction,
        externalId: i.externalId,
        contactId: i.contactId,
        contactUsername: i.contactUsername,
        text: i.text,
        mediaId: i.mediaId,
        hasAttachment: i.hasAttachment,
        occurredAt: i.occurredAt,
      },
    ];
  });
  if (!data.length) return 0;
  const r = await prisma.inboxItem.createMany({ data, skipDuplicates: true });
  return r.count;
}

/** Record an outbound DM sent from KickShot's inbox (Meta's echo would arrive too; same mid, so no double). */
export async function recordOutboundDm(o: {
  workspaceId: string;
  instagramAccountId: string;
  messageId: string;
  contactId: string;
  text: string;
}): Promise<void> {
  await prisma.inboxItem.createMany({
    data: [
      {
        workspaceId: o.workspaceId,
        instagramAccountId: o.instagramAccountId,
        kind: "DM",
        direction: "OUTBOUND",
        externalId: o.messageId,
        contactId: o.contactId,
        text: o.text.slice(0, MAX_TEXT),
      },
    ],
    skipDuplicates: true,
  });
}
