import { type NextRequest, NextResponse } from "next/server";
import { requireAuth, unauthorized } from "@/lib/require-auth";
import { getLoLeadLink } from "@/lib/partner-server";

/**
 * GET /api/lo/lead-link — the signed-in LO's own High Net Worth survey link
 * (the same one the portal shows on My Leads), for the strip at the top of
 * the page. LO sessions only; partners get their LO's link from /api/partner/me.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const caller = await requireAuth(req);
  if (!caller) return unauthorized();
  try {
    const link = await getLoLeadLink(caller.email);
    return NextResponse.json(link ?? { name: "", nmls: "", surveyUrl: null });
  } catch (err) {
    console.error("[lo/lead-link]", err);
    return NextResponse.json({ error: "Failed to load the lead link" }, { status: 500 });
  }
}
