import type { NextRequest } from "next/server";
import { authenticateServiceRequest, serviceError } from "@/lib/service/auth";
import { replyInbox, replySchema } from "@/lib/service/command";
import { handleServiceError, readJsonBody, serviceJson } from "@/lib/service/respond";

/**
 * POST /api/service/v1/inbox/reply { instagramUsername, contactId, text }
 *
 * A DM from the page to someone who wrote to it in the last 24 hours (Meta's
 * messaging window). It never starts a conversation. 422 NO_CONVERSATION /
 * WINDOW_CLOSED say why it can't be sent; 502 META_REJECTED carries Meta's words.
 */
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const auth = await authenticateServiceRequest(request);
  if (!auth.ok) return auth.response;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = replySchema.safeParse(body.body);
  if (!parsed.success) {
    return serviceError(400, "invalid input", { code: "INVALID_INPUT", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
  }
  try {
    return serviceJson(await replyInbox(auth.workspaceId, parsed.data), 201);
  } catch (error) {
    return handleServiceError(error);
  }
}
