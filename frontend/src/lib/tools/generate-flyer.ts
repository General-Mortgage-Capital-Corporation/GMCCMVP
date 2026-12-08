import { tool } from "ai";
import { z } from "zod";
import { storeArtifact } from "@/lib/tools/flyer-store";
import { MAX_INLINE_ATTACHMENT_BASE64, kb } from "@/lib/email/attachment-policy";
import type { FlyerImage } from "@/lib/email/flyer-embed";
import { renderFlyerImage } from "@/lib/email/flyer-image";
import { attachableFlyerBase64 } from "@/lib/email/flyer-pdf-compact";

const CLOUD_FUNCTIONS_BASE = "https://us-central1-gmcc-66e1e.cloudfunctions.net";

// Maps program display names to the product IDs the Cloud Function expects
const PROGRAM_TO_PRODUCT_ID: Record<string, string> = {
  // Hot Programs
  "GMCC Buy Without Sell First": "buy-without-sell-first",
  "GMCC Universe": "universe",
  "GMCC Massive": "massive",
  "GMCC: Diamond Express (Jumbo/Conforming) to $10M": "diamond-express",
  "GMCC DSCR Rental Flow": "dscr",
  "GMCC: Ocean, Borrower Prepared P&L": "ocean",
  "GMCC: Hermes, Borrower Prepared P&L": "hermes",
  "GMCC: Radiant No Income Doc/No DTI": "radiant",
  "GMCC: Crown No Income Doc/No Ratio (DTA)": "gmcc-crown",
  "GMCC Bank Statement Self Employed": "bank-statement",
  "GMCC Fabulous Jumbo": "fabulous",
  // Community Lending Programs (CRA)
  "GMCC CRA: Celebrity $10K Grant": "celebrity-10k",
  "GMCC CRA: Celebrity Forgivable $10K DPA 2nd": "forgivable-15k",
  "GMCC CRA: Cronus Grand Slam": "grand-slam",
  "GMCC CRA: Cronus Jumbo CRA": "jumbo-cra",
  "GMCC Celebrity CRA: $15k DPA": "diamond-community-lending",
  "GMCC Celebrity CRA: 100% First + $15k DPA": "celebrity-jumbo",
  "GMCC Thunder": "thunder",
  // Short names the AI agent may still pass after the 2026-10 display renames.
  "GMCC Diamond Express": "diamond-express",
  "GMCC Ocean": "ocean",
  "GMCC Hermes": "hermes",
  "GMCC Radiant": "radiant",
  "GMCC Crown": "gmcc-crown",
  "GMCC Diamond CRA": "diamond-community-lending",
  "GMCC Celebrity Jumbo": "celebrity-jumbo",
};

export function resolveProductId(programName: string): string | null {
  // Direct match
  if (PROGRAM_TO_PRODUCT_ID[programName]) return PROGRAM_TO_PRODUCT_ID[programName];

  // Case-insensitive partial match
  const lower = programName.toLowerCase();
  for (const [name, id] of Object.entries(PROGRAM_TO_PRODUCT_ID)) {
    if (name.toLowerCase() === lower) return id;
    if (lower.includes(name.toLowerCase().replace("gmcc ", ""))) return id;
  }

  return null;
}

interface AuthContext {
  firebaseToken: string;
  userEmail: string;
  /** LO's flyer title from their profile (Settings). Falls back server-side. */
  loTitle?: string;
}

/**
 * Generate a program flyer PDF (no property personalization) and return raw
 * base64. Used by the campaign engine to pre-generate ONE flyer per program at
 * campaign start — the Cloud Function needs the user's Firebase token, which
 * only exists during the interactive request, not in the cron.
 */
export async function generateProgramFlyerBase64(
  programName: string,
  auth: AuthContext,
): Promise<{ base64: string; productId: string } | { error: string }> {
  if (!auth.firebaseToken) return { error: "User not signed in." };
  const productId = resolveProductId(programName);
  if (!productId) return { error: `No flyer template for "${programName}".` };

  const payload = {
    productId,
    data: {
      loanOfficer: { userId: auth.userEmail, ...(auth.loTitle ? { title: auth.loTitle } : {}) },
    },
    previewMode: false,
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${CLOUD_FUNCTIONS_BASE}/fillPdfFlier`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.firebaseToken}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        if (attempt < 2) continue;
        return { error: `Flyer generation failed (${res.status})` };
      }
      const pdfBytes = await res.arrayBuffer();
      // Shrunk when too big to attach, so campaign emails carry the PDF instead of a link.
      return { base64: await attachableFlyerBase64(Buffer.from(pdfBytes).toString("base64")), productId };
    } catch {
      if (attempt < 2) continue;
      return { error: "Flyer generation failed." };
    }
  }
  return { error: "Flyer generation failed." };
}

export function createGenerateFlyerTool(auth: AuthContext) {
  return tool({
    description:
      "Generate a PDF flyer for a GMCC program + property combination. " +
      "Pass the program name as it appears in match results (e.g. 'GMCC CRA: Cronus Jumbo CRA'). " +
      "Returns the flyer as base64 PDF that can be attached to emails. " +
      "Pass propertyImage (a URL from fetchPropertyPhoto) to use the real listing " +
      "photo as the flyer hero image — otherwise the program's default image is used. " +
      "Requires the user to be signed in. " +
      "Programs with flyer templates: " + Object.keys(PROGRAM_TO_PRODUCT_ID).join(", ") + ". " +
      "Programs WITHOUT flyers (do NOT attempt): GMCC Jubilant, GMCC WVOE P&L, GMCC CRA: Celebrity Community Opportunity.",
    inputSchema: z.object({
      programName: z
        .string()
        .describe("GMCC program name exactly as shown in match results, e.g. 'GMCC Universe', 'GMCC Celebrity CRA: $15k DPA'"),
      address: z.string().optional().describe("Property address"),
      listingPrice: z.string().optional().describe("Listing price"),
      propertyImage: z
        .url()
        .optional()
        .describe(
          "Public URL of the property's hero photo (ideally from fetchPropertyPhoto). " +
            "Used as the flyer's main image. Omit to use the program template's default image.",
        ),
      realtorName: z.string().optional(),
      realtorPhone: z.string().optional(),
      realtorEmail: z.string().optional(),
      realtorCompany: z.string().optional(),
    }),
    execute: async (input) => {
      if (!auth.firebaseToken) {
        return { error: "User not signed in. Sign in with Outlook to generate flyers." };
      }

      const productId = resolveProductId(input.programName);
      if (!productId) {
        return {
          error: `No flyer template found for "${input.programName}". Available programs with flyers: ${Object.keys(PROGRAM_TO_PRODUCT_ID).join(", ")}`,
        };
      }

      const payload = {
        productId,
        data: {
          loanOfficer: { userId: auth.userEmail, ...(auth.loTitle ? { title: auth.loTitle } : {}) },
          ...(input.address || input.listingPrice || input.propertyImage
            ? {
                property: {
                  ...(input.address ? { address: input.address } : {}),
                  ...(input.listingPrice ? { listingPrice: input.listingPrice } : {}),
                  ...(input.propertyImage ? { photo: input.propertyImage } : {}),
                },
              }
            : {}),
          ...(input.realtorName || input.realtorEmail
            ? {
                realtor: {
                  ...(input.realtorName ? { name: input.realtorName } : {}),
                  ...(input.realtorPhone ? { phoneNumber: input.realtorPhone } : {}),
                  ...(input.realtorEmail ? { email: input.realtorEmail } : {}),
                  ...(input.realtorCompany ? { company: input.realtorCompany } : {}),
                },
              }
            : {}),
        },
        previewMode: false,
      };

      // Retry up to 3 times — Cloud Function cold starts cause intermittent failures
      const MAX_RETRIES = 3;
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
          const res = await fetch(`${CLOUD_FUNCTIONS_BASE}/fillPdfFlier`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${auth.firebaseToken}`,
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(30_000),
          });

          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            console.error(`[generateFlyer] attempt ${attempt}/${MAX_RETRIES} failed: ${res.status}`, err);
            if (attempt < MAX_RETRIES) continue;
            return { error: err.error ?? `Flyer generation failed (${res.status})` };
          }

          const pdfBytes = await res.arrayBuffer();
          // A flyer too big to attach is shrunk (pages as print-resolution
          // images) so it can still go as a PDF instead of a link.
          const base64 = await attachableFlyerBase64(Buffer.from(pdfBytes).toString("base64"));

          // Store PDF server-side to avoid bloating conversation context
          let image: FlyerImage | undefined;
          try {
            image = await renderFlyerImage(new Uint8Array(pdfBytes));
          } catch (err) {
            console.error("[generateFlyer] could not render the flyer image:", err);
          }
          const flyerRef = await storeArtifact("pdf", base64, `GMCC-${productId}-flyer.pdf`, { productId, image });
          const canAttach = base64.length <= MAX_INLINE_ATTACHMENT_BASE64;
          const sizeKB = kb(base64.length);

          return {
            success: true,
            programName: input.programName,
            productId,
            flyerRef,
            sizeKB,
            canEmbed: !!image,
            canAttach,
            note: image
              ? "Can be shown in the email body — draft with flyerDelivery 'embedded' and send with flyerDelivery 'embed', unless the user asked for an attachment."
              : canAttach
              ? "Fits Outlook's attachment limit — draft with flyerDelivery 'attached' and send with this flyerRef."
              : `${Math.round(sizeKB / 102.4) / 10} MB is over Outlook's attachment limit — draft with flyerDelivery 'linked' and send with flyerDelivery 'link' (a personalized portal link to this flyer is added under the text).`,
          };
        } catch (err) {
          console.error(`[generateFlyer] attempt ${attempt}/${MAX_RETRIES} threw:`, err);
          if (attempt < MAX_RETRIES) continue;
          if (err instanceof Error && err.message.includes("timeout")) {
            return { error: "Flyer generation timed out after 3 attempts." };
          }
          return { error: "Flyer generation failed after 3 attempts." };
        }
      }
    },
  });
}
