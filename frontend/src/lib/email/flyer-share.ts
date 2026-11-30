/**
 * The PDF behind a flyer shown in an email.
 *
 * A flyer in the email body is a picture of page 1; the recipient needs a way
 * to open and print the real thing. That link used to go to the portal's stock
 * flyer for the program, which carries the LO at best and never the property
 * or the realtor, so a realtor who clicked a flyer made for their listing got
 * a generic one (2026-11-30). Now the exact PDF the picture was made from is
 * kept in Firebase Storage under an unguessable id and served by
 * /api/flyer/{id}.
 */
import "server-only";

import { randomBytes } from "crypto";
import { getStorage } from "firebase-admin/storage";
import { getAdminApp } from "@/lib/firestore-admin";
import { isSharedFlyerId, sharedFlyerUrl } from "@/lib/email/attachment-policy";

const BUCKET = process.env.FIREBASE_STORAGE_BUCKET || "gmcc-66e1e.firebasestorage.app";
const PREFIX = "shared-flyers";

function file(id: string) {
  const app = getAdminApp();
  if (!app) throw new Error("Firebase Admin not configured");
  return getStorage(app).bucket(BUCKET).file(`${PREFIX}/${id}.pdf`);
}

/** Keep a flyer PDF and return its public link, or null when it couldn't be saved. */
export async function shareFlyerPdf(pdf: Uint8Array, productId?: string): Promise<string | null> {
  try {
    const id = randomBytes(16).toString("hex");
    await file(id).save(Buffer.from(pdf), {
      contentType: "application/pdf",
      resumable: false,
      metadata: { metadata: { productId: productId ?? "" } },
    });
    return sharedFlyerUrl(id);
  } catch (err) {
    console.error("[flyer-share] could not save the flyer:", productId, err);
    return null;
  }
}

/** A shared flyer's bytes and program, or null when the id is unknown. */
export async function readSharedFlyer(id: string): Promise<{ pdf: Buffer; productId: string } | null> {
  if (!isSharedFlyerId(id)) return null;
  try {
    const f = file(id);
    const [[pdf], [meta]] = await Promise.all([f.download(), f.getMetadata()]);
    return { pdf, productId: String(meta.metadata?.productId ?? "") };
  } catch {
    return null;
  }
}
