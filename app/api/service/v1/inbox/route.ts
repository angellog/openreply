import type { NextRequest } from "next/server";
import { authenticateServiceRequest } from "@/lib/service/auth";
import { listInbox } from "@/lib/service/command";
import { serviceJson } from "@/lib/service/respond";

/**
 * GET /api/service/v1/inbox?since=ISO&limit=400
 *
 * Every DM and comment on the workspace's Instagram accounts (kept as the
 * webhook delivers them, lib/inbox/record.ts) and the WhatsApp chats, for
 * KickShot's shared inbox. Contract: docs/kickshot.md.
 */
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await authenticateServiceRequest(request);
  if (!auth.ok) return auth.response;
  const q = request.nextUrl.searchParams;
  const sinceRaw = q.get("since");
  const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw) : undefined;
  const limit = Number(q.get("limit")) || undefined;
  return serviceJson(await listInbox(auth.workspaceId, { since, limit, resolveNames: q.get("names") !== "0" }));
}
