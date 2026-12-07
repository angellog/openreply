import type { NextRequest } from "next/server";
import { authenticateServiceRequest } from "@/lib/service/auth";
import { accountInsights } from "@/lib/service/command";
import { serviceJson } from "@/lib/service/respond";

/**
 * GET /api/service/v1/insights?days=7
 *
 * Per page: followers (+ change), reach, profile views, accounts engaged,
 * interactions, posts with likes/comments, DMs in/out, comments, campaign DMs,
 * link clicks, WhatsApp leads, away replies. Live numbers come from Meta with
 * the page's stored token; anything Meta won't give is null, never an error.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const auth = await authenticateServiceRequest(request);
  if (!auth.ok) return auth.response;
  const days = Number(request.nextUrl.searchParams.get("days")) || 7;
  return serviceJson(await accountInsights(auth.workspaceId, days));
}
