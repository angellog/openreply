/**
 * KickShot Command Center: the stored inbox, the away message and the service
 * routes that serve them. Prisma and Meta are mocked; the parser and decision
 * logic run for real.
 */

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, meta } = vi.hoisted(() => ({
  db: {
    workspace: { findUnique: vi.fn() },
    instagramAccount: { findMany: vi.fn() },
    inboxItem: { createMany: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), groupBy: vi.fn() },
    autoReplyRule: { findFirst: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    autoReplyLog: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), groupBy: vi.fn() },
    whatsAppLead: { findMany: vi.fn(), groupBy: vi.fn() },
    dmLog: { groupBy: vi.fn() },
    linkClick: { groupBy: vi.fn() },
    followerSnapshot: { findMany: vi.fn() },
  },
  meta: {
    sendDirectMessage: vi.fn(),
    getMessagingUserProfile: vi.fn(),
    getUserInfo: vi.fn(),
    getUserMedia: vi.fn(),
    getAccountTotals: vi.fn(),
  },
}));

vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/meta/client", () => ({
  ...meta,
  MetaApiError: class MetaApiError extends Error {},
}));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (t: string) => `plain:${t}` }));
vi.mock("@/lib/service/rate-limit", () => ({ checkServiceRateLimit: async () => ({ allowed: true, limit: 120, retryAfterSeconds: 0 }) }));
vi.mock("@/lib/queue/client", () => ({ getCurrentDMCount: async () => 0 }));
vi.mock("@/lib/utils/rate-limiter", () => ({ getCurrentDMCount: async () => 0, RATE_LIMIT_MAX: 750 }));

import { parseInboxItems, recordInboxItems } from "@/lib/inbox/record";
import { decideAway, isRelayedAccount, processAwayMessage } from "@/lib/autoreply/away";
import { GET as inboxGET } from "@/app/api/service/v1/inbox/route";
import { POST as replyPOST } from "@/app/api/service/v1/inbox/reply/route";
import { GET as autoGET, PUT as autoPUT } from "@/app/api/service/v1/auto-replies/route";

const TOKEN = "service-token-for-tests";
const WS = "ws_1";
const ACCOUNT = { id: "acc_1", workspaceId: WS, instagramId: "1784100", username: "legitsneakers.ug", accessToken: "enc", tokenExpiresAt: null, webhookSubscribed: true };

function req(method: string, path: string, body?: unknown, token = TOKEN) {
  return new Request(`https://or.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-forwarded-for": "1.2.3.4" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }) as unknown as import("next/server").NextRequest;
}
const withUrl = (r: import("next/server").NextRequest) => Object.assign(r, { nextUrl: new URL(r.url) });

beforeEach(() => {
  vi.clearAllMocks();
  db.workspace.findUnique.mockResolvedValue({ id: WS });
  process.env.OPENREPLY_SERVICE_TOKEN_SHA256 = createHash("sha256").update(TOKEN).digest("hex");
  process.env.OPENREPLY_SERVICE_WORKSPACE_ID = WS;
  delete process.env.AGENT_RELAY_URL;
  delete process.env.AGENT_RELAY_SECRET;
  delete process.env.AGENT_RELAY_ACCOUNT_IDS;
});

// ─── parser ─────────────────────────────────────────────────────────────────

const dm = (o: Record<string, unknown> = {}, account = "1784100") => ({
  object: "instagram",
  entry: [{ id: account, time: 1765100000, messaging: [{ sender: { id: "555001" }, recipient: { id: account }, timestamp: 1765100000123, message: { mid: "mid.1", text: "size 43?" }, ...o }] }],
});

describe("parseInboxItems", () => {
  it("keeps an inbound DM with its sender and time", () => {
    expect(parseInboxItems(dm())).toEqual([
      expect.objectContaining({ instagramId: "1784100", kind: "DM", direction: "INBOUND", externalId: "mid.1", contactId: "555001", text: "size 43?", occurredAt: new Date(1765100000123) }),
    ]);
  });

  it("keeps the page's own echo as OUTBOUND, addressed to the recipient", () => {
    const p = dm({ sender: { id: "1784100" }, recipient: { id: "555001" }, message: { mid: "mid.2", text: "yes, 43 available", is_echo: true } });
    expect(parseInboxItems(p)).toEqual([expect.objectContaining({ direction: "OUTBOUND", contactId: "555001", externalId: "mid.2" })]);
  });

  it("labels a photo with no text and drops deleted or unsupported messages", () => {
    expect(parseInboxItems(dm({ message: { mid: "m3", attachments: [{ type: "image" }] } }))[0]).toMatchObject({ text: "[image]", hasAttachment: true });
    expect(parseInboxItems(dm({ message: { mid: "m4", text: "x", is_deleted: true } }))).toEqual([]);
    expect(parseInboxItems(dm({ message: { mid: "m5", is_unsupported: true } }))).toEqual([]);
  });

  it("keeps other people's comments and skips the page's own", () => {
    const p = {
      object: "instagram",
      entry: [{ id: "1784100", time: 1765100000, changes: [
        { field: "comments", value: { id: "c1", text: "price?", from: { id: "555002", username: "buyer2" }, media: { id: "media9" } } },
        { field: "comments", value: { id: "c2", text: "DM sent!", from: { id: "1784100", username: "legitsneakers.ug" }, media: { id: "media9" } } },
      ] }],
    };
    expect(parseInboxItems(p)).toEqual([expect.objectContaining({ kind: "COMMENT", externalId: "c1", contactUsername: "buyer2", mediaId: "media9", occurredAt: new Date(1765100000 * 1000) })]);
  });

  it("ignores payloads that aren't Instagram's", () => {
    expect(parseInboxItems({ object: "page", entry: [] })).toEqual([]);
    expect(parseInboxItems(null)).toEqual([]);
  });
});

describe("recordInboxItems", () => {
  it("stores only connected accounts' items, with skipDuplicates so redelivery is a no-op", async () => {
    db.instagramAccount.findMany.mockResolvedValue([{ id: "acc_1", instagramId: "1784100", workspaceId: WS }]);
    db.inboxItem.createMany.mockResolvedValue({ count: 1 });
    const payload = { object: "instagram", entry: [...dm().entry, ...dm({}, "999999").entry] };
    expect(await recordInboxItems(payload)).toBe(1);
    const call = db.inboxItem.createMany.mock.calls[0][0];
    expect(call.skipDuplicates).toBe(true);
    expect(call.data).toEqual([expect.objectContaining({ workspaceId: WS, instagramAccountId: "acc_1", externalId: "mid.1" })]);
    expect(call.data[0]).not.toHaveProperty("instagramId");
  });
});

// ─── away message ───────────────────────────────────────────────────────────

const RULE = { id: "rule_1", isActive: true, message: "We don't reply here. WhatsApp 0789 652 909 or DM @feetbitgroup.", cooldownHours: 24, skipWhenRelayed: true };

describe("decideAway", () => {
  const base = { rule: RULE, campaignAnswered: false, accountRelayed: false, lastSentAt: null };
  it("sends when on, unanswered, not relayed, outside the cooldown", () => {
    expect(decideAway(base)).toBe("send");
    expect(decideAway({ ...base, lastSentAt: new Date(Date.now() - 25 * 3600_000) })).toBe("send");
  });
  it("stays quiet when off, empty, answered by a campaign, relayed to the agent, or inside the cooldown", () => {
    expect(decideAway({ ...base, rule: null })).toBe("inactive");
    expect(decideAway({ ...base, rule: { ...RULE, isActive: false } })).toBe("inactive");
    expect(decideAway({ ...base, rule: { ...RULE, message: "  " } })).toBe("empty");
    expect(decideAway({ ...base, campaignAnswered: true })).toBe("campaign");
    expect(decideAway({ ...base, accountRelayed: true })).toBe("relayed");
    expect(decideAway({ ...base, accountRelayed: true, rule: { ...RULE, skipWhenRelayed: false } })).toBe("send");
    expect(decideAway({ ...base, lastSentAt: new Date(Date.now() - 3600_000) })).toBe("cooldown");
  });
  it("knows which accounts are relayed to the agent", () => {
    expect(isRelayedAccount("1", {})).toBe(false);
    expect(isRelayedAccount("1", { AGENT_RELAY_URL: "https://a", AGENT_RELAY_SECRET: "s" })).toBe(true);
    expect(isRelayedAccount("1", { AGENT_RELAY_URL: "https://a", AGENT_RELAY_SECRET: "s", AGENT_RELAY_ACCOUNT_IDS: "2,3" })).toBe(false);
  });
});

describe("processAwayMessage", () => {
  beforeEach(() => {
    db.autoReplyRule.findFirst.mockResolvedValue({ ...RULE, instagramAccount: { id: "acc_1", instagramId: "1784100", accessToken: "enc", workspaceId: WS } });
    db.autoReplyLog.findFirst.mockResolvedValue(null);
    db.autoReplyLog.create.mockResolvedValue({});
    db.autoReplyLog.update.mockResolvedValue({});
    db.inboxItem.createMany.mockResolvedValue({ count: 1 });
    meta.sendDirectMessage.mockResolvedValue({ recipient_id: "555001", message_id: "mid.out" });
  });
  const job = { instagramAccountId: "1784100", messageId: "mid.1", senderId: "555001", campaignAnswered: false };

  it("claims the message, sends the rule's text with the page token, logs SENT and records it in the inbox", async () => {
    expect(await processAwayMessage(job)).toBe("send");
    expect(db.autoReplyLog.create).toHaveBeenCalledWith({ data: { ruleId: "rule_1", contactId: "555001", messageId: "mid.1", status: "SENDING" } });
    expect(meta.sendDirectMessage).toHaveBeenCalledWith("plain:enc", "1784100", "555001", RULE.message);
    expect(db.autoReplyLog.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "SENT" } }));
    expect(db.inboxItem.createMany.mock.calls[0][0].data[0]).toMatchObject({ direction: "OUTBOUND", externalId: "mid.out", text: RULE.message });
  });

  it("never sends twice for one message: a duplicate job loses the claim", async () => {
    db.autoReplyLog.create.mockRejectedValue(new Error("Unique constraint failed"));
    await processAwayMessage(job);
    expect(meta.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("respects the cooldown per person", async () => {
    db.autoReplyLog.findFirst.mockResolvedValue({ createdAt: new Date(Date.now() - 600_000) });
    expect(await processAwayMessage(job)).toBe("cooldown");
    expect(meta.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("logs a failed send without throwing (the campaign half must not re-run)", async () => {
    meta.sendDirectMessage.mockRejectedValue(new Error("outside of allowed window"));
    await expect(processAwayMessage(job)).resolves.toBe("send");
    expect(db.autoReplyLog.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "FAILED", error: "outside of allowed window" } }));
  });
});

// ─── routes ─────────────────────────────────────────────────────────────────

describe("service routes", () => {
  it("refuse a wrong token", async () => {
    const r = await inboxGET(withUrl(req("GET", "/api/service/v1/inbox", undefined, "wrong")));
    expect(r.status).toBe(401);
  });

  it("GET /inbox returns items with names filled in and WhatsApp chats", async () => {
    db.inboxItem.findMany
      .mockResolvedValueOnce([{ id: "i1", instagramAccountId: "acc_1", kind: "DM", direction: "INBOUND", externalId: "mid.1", contactId: "555001", contactUsername: null, text: "size 43?", mediaId: null, hasAttachment: false, occurredAt: new Date("2026-12-07T10:00:00Z"), instagramAccount: ACCOUNT }])
      .mockResolvedValueOnce([]);
    meta.getMessagingUserProfile.mockResolvedValue({ username: "buyer1", name: "B" });
    db.inboxItem.updateMany.mockResolvedValue({ count: 1 });
    db.whatsAppLead.findMany.mockResolvedValue([{ id: "l1", chatId: "256700@c.us", phone: "256700", displayName: "Ann", sessionId: "s", refSlug: "abc", automation: null, instagramAccount: null, lastInboundAt: new Date(), lastOutboundAt: null, createdAt: new Date(), messages: [{ direction: "INBOUND", body: "hi", createdAt: new Date() }] }]);
    const r = await inboxGET(withUrl(req("GET", "/api/service/v1/inbox")));
    const body = await r.json();
    expect(r.status).toBe(200);
    expect(body.items[0]).toMatchObject({ account: "legitsneakers.ug", contact: { id: "555001", username: "buyer1" }, text: "size 43?" });
    expect(body.whatsapp[0]).toMatchObject({ phone: "256700", messages: [{ direction: "INBOUND", body: "hi" }] });
    expect(db.inboxItem.updateMany).toHaveBeenCalled();
  });

  it("POST /inbox/reply answers only inside the 24 h window of someone who wrote", async () => {
    db.instagramAccount.findMany.mockResolvedValue([ACCOUNT]);
    db.inboxItem.findFirst.mockResolvedValueOnce(null);
    const none = await replyPOST(req("POST", "/api/service/v1/inbox/reply", { instagramUsername: "@legitsneakers.ug", contactId: "555001", text: "Yes!" }));
    expect([none.status, (await none.json()).code]).toEqual([422, "NO_CONVERSATION"]);

    db.inboxItem.findFirst.mockResolvedValueOnce({ occurredAt: new Date(Date.now() - 30 * 3600_000) });
    const old = await replyPOST(req("POST", "/api/service/v1/inbox/reply", { instagramUsername: "legitsneakers.ug", contactId: "555001", text: "Yes!" }));
    expect([old.status, (await old.json()).code]).toEqual([422, "WINDOW_CLOSED"]);

    db.inboxItem.findFirst.mockResolvedValueOnce({ occurredAt: new Date(Date.now() - 3600_000) });
    meta.sendDirectMessage.mockResolvedValue({ recipient_id: "555001", message_id: "mid.r" });
    db.inboxItem.createMany.mockResolvedValue({ count: 1 });
    const ok = await replyPOST(req("POST", "/api/service/v1/inbox/reply", { instagramUsername: "legitsneakers.ug", contactId: "555001", text: "Yes!" }));
    expect(ok.status).toBe(201);
    expect(meta.sendDirectMessage).toHaveBeenCalledWith("plain:enc", "1784100", "555001", "Yes!");

    const bad = await replyPOST(req("POST", "/api/service/v1/inbox/reply", { instagramUsername: "x", contactId: "not-an-id", text: "" }));
    expect([bad.status, (await bad.json()).code]).toEqual([400, "INVALID_INPUT"]);
  });

  it("PUT /auto-replies upserts one account's rule; GET lists every account", async () => {
    db.instagramAccount.findMany.mockResolvedValue([{ id: "acc_1", username: "legitsneakers.ug", instagramId: "1784100", autoReplyRule: null }]);
    db.autoReplyRule.upsert.mockResolvedValue({ ...RULE, updatedAt: new Date(), updatedBy: "kickshot" });
    const put = await autoPUT(req("PUT", "/api/service/v1/auto-replies", { instagramUsername: "legitsneakers.ug", isActive: true, message: RULE.message }));
    expect(put.status).toBe(200);
    expect(db.autoReplyRule.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { instagramAccountId: "acc_1" }, create: expect.objectContaining({ workspaceId: WS, isActive: true, cooldownHours: 24, skipWhenRelayed: true }) }));
    expect((await put.json()).account).toMatchObject({ instagramUsername: "legitsneakers.ug", rule: { isActive: true } });

    const unknown = await autoPUT(req("PUT", "/api/service/v1/auto-replies", { instagramUsername: "nobody", isActive: true, message: "x" }));
    expect([unknown.status, (await unknown.json()).code]).toEqual([422, "UNKNOWN_ACCOUNT"]);

    db.autoReplyLog.groupBy.mockResolvedValue([]);
    const list = await autoGET(withUrl(req("GET", "/api/service/v1/auto-replies")));
    expect((await list.json()).accounts).toEqual([{ instagramUsername: "legitsneakers.ug", relayedToAgent: false, rule: null, sent7d: 0 }]);
  });
});
