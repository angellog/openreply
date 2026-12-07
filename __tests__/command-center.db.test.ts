/**
 * The Command Center tables on a real Postgres: the inbox dedups redelivered
 * webhooks, the away-message claim is unique per message, and the inbox route
 * reads it all back. Runs when SERVICE_API_TEST_DATABASE_URL names a localhost
 * database ending in _test (same gate as service-api.db.test.ts):
 *
 *   createdb openreply_test && SERVICE_API_TEST_DATABASE_URL=postgresql://$USER@localhost:5432/openreply_test \
 *     sh -c 'DATABASE_URL=$SERVICE_API_TEST_DATABASE_URL npx prisma migrate deploy && npx vitest run __tests__/command-center.db.test.ts'
 */

import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const DB_URL = process.env.SERVICE_API_TEST_DATABASE_URL ?? "";
const safe = (() => {
  try {
    const u = new URL(DB_URL);
    return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname) && u.pathname.replace(/^\//, "").endsWith("_test");
  } catch {
    return false;
  }
})();
if (DB_URL && !safe) throw new Error("SERVICE_API_TEST_DATABASE_URL must be a localhost database whose name ends in _test");
if (DB_URL) process.env.DATABASE_URL = DB_URL;

import { NextRequest } from "next/server";

const run = describe.skipIf(!DB_URL);

run("Command Center on Postgres", () => {
  const TOKEN = randomBytes(32).toString("hex");
  const suffix = randomBytes(4).toString("hex");
  const IG = `ig-${suffix}`;
  let prisma: typeof import("@/lib/db/client").prisma;
  let ownerId = "";
  let workspaceId = "";
  let accountId = "";

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("OPENREPLY_SERVICE_RATE_LIMIT_PER_MINUTE", "1000");
    ({ prisma } = await import("@/lib/db/client"));
    ownerId = (await prisma.user.create({ data: { email: `cc-${suffix}@test.invalid` } })).id;
    workspaceId = (await prisma.workspace.create({ data: { name: `CC ${suffix}`, ownerId } })).id;
    accountId = (
      await prisma.instagramAccount.create({
        data: { workspaceId, instagramId: IG, username: "legitsneakers.ug", accessToken: "x", tokenExpiresAt: new Date(Date.now() + 864e5), webhookSubscribed: true },
      })
    ).id;
    vi.stubEnv("OPENREPLY_SERVICE_TOKEN_SHA256", createHash("sha256").update(TOKEN).digest("hex"));
    vi.stubEnv("OPENREPLY_SERVICE_WORKSPACE_ID", workspaceId);
  });

  afterAll(async () => {
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => undefined);
  });

  it("stores a DM and a comment once, however often Meta redelivers", async () => {
    const { recordInboxItems } = await import("@/lib/inbox/record");
    const payload = {
      object: "instagram",
      entry: [
        {
          id: IG,
          time: Math.floor(Date.now() / 1000),
          messaging: [{ sender: { id: "555001" }, recipient: { id: IG }, timestamp: Date.now(), message: { mid: `mid-${suffix}`, text: "size 43?" } }],
          changes: [{ field: "comments", value: { id: `c-${suffix}`, text: "price?", from: { id: "555002", username: "buyer2" }, media: { id: "m1" } } }],
        },
      ],
    };
    expect(await recordInboxItems(payload)).toBe(2);
    expect(await recordInboxItems(payload)).toBe(0);
    expect(await prisma.inboxItem.count({ where: { instagramAccountId: accountId } })).toBe(2);
  });

  it("lets only one away-message claim per inbound message", async () => {
    const rule = await prisma.autoReplyRule.create({ data: { workspaceId, instagramAccountId: accountId, isActive: true, message: "Away" } });
    await prisma.autoReplyLog.create({ data: { ruleId: rule.id, contactId: "555001", messageId: `mid-${suffix}`, status: "SENDING" } });
    await expect(prisma.autoReplyLog.create({ data: { ruleId: rule.id, contactId: "555001", messageId: `mid-${suffix}`, status: "SENDING" } })).rejects.toThrow();
  });

  it("serves the inbox through the service route", async () => {
    const { GET } = await import("../app/api/service/v1/inbox/route");
    const r = await GET(new NextRequest("https://or.test/api/service/v1/inbox?names=0", { headers: { authorization: `Bearer ${TOKEN}`, "x-forwarded-for": "127.0.0.1" } }));
    const body = await r.json();
    expect(r.status).toBe(200);
    expect(body.items.map((i: { kind: string }) => i.kind).sort()).toEqual(["COMMENT", "DM"]);
    expect(body.items.find((i: { kind: string }) => i.kind === "COMMENT")).toMatchObject({ account: "legitsneakers.ug", contact: { username: "buyer2" } });
  });
});
