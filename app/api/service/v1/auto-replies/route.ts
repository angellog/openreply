import type { NextRequest } from "next/server";
import { authenticateServiceRequest, serviceError } from "@/lib/service/auth";
import { autoReplySchema, listAutoReplies, putAutoReply } from "@/lib/service/command";
import { handleServiceError, readJsonBody, serviceJson } from "@/lib/service/respond";

/**
 * GET /api/service/v1/auto-replies
 * PUT /api/service/v1/auto-replies { instagramUsername, isActive, message, cooldownHours?, skipWhenRelayed? }
 *
 * Each account's away message (lib/autoreply/away.ts): sent to a DM no keyword
 * campaign answered, once per person per cooldown. Off until switched on.
 */
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await authenticateServiceRequest(request);
  if (!auth.ok) return auth.response;
  return serviceJson({ accounts: await listAutoReplies(auth.workspaceId) });
}

export async function PUT(request: NextRequest) {
  const auth = await authenticateServiceRequest(request);
  if (!auth.ok) return auth.response;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = autoReplySchema.safeParse(body.body);
  if (!parsed.success) {
    return serviceError(400, "invalid input", { code: "INVALID_INPUT", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
  }
  try {
    return serviceJson({ account: await putAutoReply(auth.workspaceId, parsed.data) });
  } catch (error) {
    return handleServiceError(error);
  }
}
