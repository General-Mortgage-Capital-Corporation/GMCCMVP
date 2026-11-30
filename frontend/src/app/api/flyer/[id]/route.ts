import { type NextRequest, NextResponse } from "next/server";
import { readSharedFlyer } from "@/lib/email/flyer-share";

export const runtime = "nodejs";

/**
 * Public: the PDF behind a flyer shown in an email (see flyer-share.ts). The
 * id is 128 random bits and is only ever handed to the email's recipients.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const flyer = await readSharedFlyer(id);
  if (!flyer) return NextResponse.json({ error: "This flyer is no longer available." }, { status: 404 });
  const name = flyer.productId.replace(/[^a-zA-Z0-9-]/g, "") || "program";
  return new Response(new Uint8Array(flyer.pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="GMCC-${name}-flyer.pdf"`,
      "Cache-Control": "private, max-age=3600",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
