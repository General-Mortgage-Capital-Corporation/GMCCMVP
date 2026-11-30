"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { authedFetch } from "@/lib/authed-fetch";
import LoadingSpinner from "@/components/LoadingSpinner";
import { emailRequest } from "@/lib/msal-config";
import { getSignatureHtml, hasSignature, buildHtmlBodyWithSignature } from "@/lib/signature-store";
import SignatureFixModal from "@/components/SignatureFixModal";
import { trackEvent } from "@/lib/posthog";
import FollowUpToggle from "@/components/FollowUpToggle";
import AgentIntelCard from "./AgentIntelCard";
import type { RealtorInfo } from "./FlierButton";
import { verifyEmailForSend, isSendAllowed } from "@/lib/use-email-validation";
import { SendBlockedNotice } from "@/components/EmailValidationIndicator";
import type { DeliverabilityResult } from "@/lib/email-deliverability";
import { getLOInfo } from "@/lib/lo-info-store";
import { appendFlyerLink, mentionsAttachment, portalFlyerUrl } from "@/lib/email/attachment-policy";
import {
  MAX_EMBEDDED_FLYERS,
  embedImageSpec,
  defaultEmbedIds,
  describeFlyerCounts,
  flyerImageFromBlob,
  flyerLinkFor,
  flyerImagesHtml,
  inlineFlyerAttachment,
  pdfShareBytes,
  splitByBudget,
  toggleEmbedId,
  type EmbeddedFlyer,
} from "@/lib/email/flyer-embed";
import EmailPreviewModal from "@/components/email/EmailPreviewModal";
import type { PreviewAttachment, PreviewableMessage } from "@/lib/email/message-preview";

type GraphAttachment = PreviewAttachment & { "@odata.type": "#microsoft.graph.fileAttachment" };

/** A message ready to post, plus what the confirmation says about it. */
interface BuiltEmail {
  /** Exactly what is posted to Graph sendMail. */
  message: PreviewableMessage;
  flyerNote: string;
  withSig: boolean;
  /** Flyers that couldn't be generated and were left out. */
  failed: number;
}

type RecipientTab = "realtor" | "borrower" | "myself";

interface ProgramEntry {
  name: string;
  product_id?: string;
}

interface MultiEmailModalProps {
  programs: ProgramEntry[];
  summary: string;
  propertyAddress?: string;
  listingPrice?: number;
  /** Called when the user corrects the price at the email step (kept in sync
   *  with the property modal's override). Omit to hide the price editor. */
  onPriceChange?: (price: number | null) => void;
  realtorInfo: RealtorInfo;
  /** Pre-fetched research text from the summary modal */
  preResearch?: string | null;
  onClose: () => void;
  /** Go back to the summary modal */
  onBackToSummary?: () => void;
  /** Fetch a PDF for a given productId. Returns null if unavailable. */
  /** maxBytes: shrink the PDF to fit when it is bigger (it is being attached). */
  fetchPdf: (productId: string, format?: "pdf" | "jpeg", maxBytes?: number) => Promise<Blob | null>;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    blob.arrayBuffer().then((buf) => {
      const bytes = new Uint8Array(buf);
      let binary = "";
      const CHUNK = 8192;
      for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
      }
      resolve(btoa(binary));
    }).catch(reject);
  });
}

/** Build a nicely formatted HTML document from the markdown summary. */
function buildSummaryHtml(
  markdown: string,
  programs: ProgramEntry[],
  address?: string,
  price?: number,
): string {
  // Convert markdown to simple HTML
  let html = markdown
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    .replace(/^### (.+)$/gm, '<h3 style="margin:16px 0 6px;font-size:14px;color:#374151">$1</h3>')
    .replace(/^## (.+)$/gm, '<h2 style="margin:20px 0 8px;font-size:16px;color:#1f2937">$1</h2>')
    .replace(/^# (.+)$/gm, '<h1 style="margin:24px 0 10px;font-size:18px;color:#111827">$1</h1>')
    .replace(/^---$/gm, '<hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0">')
    .replace(/^\d+\.\s+(.+)$/gm, '<li style="margin:2px 0">$1</li>')
    .replace(/^[-*]\s+(.+)$/gm, '<li style="margin:2px 0">$1</li>')
    .replace(/\n/g, "<br>");

  // Wrap consecutive <li> in <ul>
  html = html.replace(/(<li[^>]*>.*?<\/li><br>?)+/g, (match) =>
    '<ul style="margin:8px 0;padding-left:20px">' + match.replace(/<br>/g, "") + "</ul>",
  );

  const priceStr = price ? `$${price.toLocaleString()}` : "";
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Program Summary</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#374151;line-height:1.6">
<div style="border-bottom:2px solid #dc2626;padding-bottom:12px;margin-bottom:20px">
<h1 style="margin:0;font-size:20px;color:#dc2626">GMCC Multi-Program Summary</h1>
${address ? `<p style="margin:4px 0 0;color:#6b7280;font-size:13px">${esc(address)}${priceStr ? ` — ${priceStr}` : ""}</p>` : ""}
<p style="margin:4px 0 0;color:#6b7280;font-size:13px">Programs: ${programs.map((p) => esc(p.name)).join(", ")}</p>
</div>
${html}
<div style="margin-top:24px;padding-top:12px;border-top:1px solid #e5e7eb;color:#9ca3af;font-size:11px">
Generated by GMCC Program Matching Tool
</div>
</body></html>`;
}

export default function MultiEmailModal({
  programs,
  summary,
  propertyAddress,
  listingPrice,
  onPriceChange,
  realtorInfo,
  preResearch,
  onClose,
  onBackToSummary,
  fetchPdf,
}: MultiEmailModalProps) {
  const { user, signIn, getMsalAccessToken, getIdToken } = useAuth();

  const [tab, setTab] = useState<RecipientTab>("realtor");
  const [toEmail, setToEmail] = useState("");
  const [toName, setToName] = useState("");
  const [ccEmail, setCcEmail] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendProgress, setSendProgress] = useState("");
  const [aiSearched, setAiSearched] = useState(false);
  const [attachSummary, setAttachSummary] = useState(false);
  const [sentWithSig, setSentWithSig] = useState(false);
  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpDays, setFollowUpDays] = useState(3);
  const [followUpMode, setFollowUpMode] = useState<"remind" | "auto-send">("remind");
  const [agentResearch, setAgentResearch] = useState<string | null>(preResearch ?? null);
  const [sigFixOpen, setSigFixOpen] = useState(false);
  const [sigOk, setSigOk] = useState(() => hasSignature());
  // Preview: open while `previewing`; `preview` is the built message (null while building).
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<BuiltEmail | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const autoGenTriggered = useRef(false);

  const loName = user?.displayName || user?.email || "Loan Officer";
  const programsWithFlyer = programs.filter((p) => p.product_id);
  const flyerIds = programsWithFlyer.map((p) => p.product_id!);
  const [embedChoice, setEmbedChoice] = useState<string[]>(() => defaultEmbedIds(flyerIds));
  const embedIds = embedChoice.filter((id) => flyerIds.includes(id));
  const [sentFlyers, setSentFlyers] = useState("");

  // Send-time deliverability blockers — verify only at click time (see EmailModal).
  const skipValidation = tab === "myself";
  const [verifying, setVerifying] = useState(false);
  const [toBlocked, setToBlocked] = useState<DeliverabilityResult | null>(null);
  const [ccBlocked, setCcBlocked] = useState<DeliverabilityResult | null>(null);
  const toFieldRef = useRef<HTMLDivElement | null>(null);
  const ccFieldRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll to the blocked field — the Send button is at the bottom of
  // the modal so the inline warning could otherwise end up off-screen.
  useEffect(() => {
    const target = toBlocked ? toFieldRef.current : ccBlocked ? ccFieldRef.current : null;
    if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [toBlocked, ccBlocked]);

  const realtorEmail = realtorInfo.email;
  const realtorName = realtorInfo.name;
  useEffect(() => {
    setError(null);
    setSent(false);
    setCcEmail("");
    setAiPrompt("");
    if (tab === "myself") {
      setToEmail(user?.email ?? "");
      setToName(loName);
      setSubject(`Program Flyers: ${programs.map((p) => p.name).join(", ")}`);
      const price = listingPrice ? `$${listingPrice.toLocaleString()}` : "N/A";
      setBody(
        [
          `Saving these program flyers for my records.`,
          "",
          `Property: ${propertyAddress || "N/A"}`,
          `Listing Price: ${price}`,
          `Programs: ${programs.map((p) => p.name).join(", ")}`,
          "",
          `${programsWithFlyer.length} flyer(s) included.`,
        ].join("\n"),
      );
    } else if (tab === "realtor") {
      setToEmail(realtorEmail);
      setToName(realtorName);
      setSubject("");
      setBody("");
    } else {
      setToEmail("");
      setToName("");
      setSubject("");
      setBody("");
    }
    // Reset ONLY when the tab changes. It used to also depend on `user` and the
    // realtor fields, and AuthContext swaps in a new user object on every token
    // refresh — often right as the LO hits Send — which wiped an edited subject
    // and body ("Subject is required", blank fields; Laurie's Radius Check lab,
    // 2026-11-26). The recipient is kept current by the effect below instead.
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the recipient in sync without touching the subject or body.
  const userEmail = user?.email ?? "";
  useEffect(() => {
    if (tab === "myself") setToEmail(userEmail);
    else if (tab === "realtor") {
      setToEmail(realtorEmail);
      setToName(realtorName);
    }
  }, [tab, userEmail, realtorEmail, realtorName]);

  const generateEmail = useCallback(async (prompt: string, researchOverride?: string | null) => {
    setAiLoading(true);
    setError(null);
    try {
      const res = await authedFetch("/api/suggest-multi-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipientType: tab,
          userPrompt: prompt,
          programs: programs.map((p) => p.name),
          summary,
          propertyAddress,
          listingPrice: listingPrice ? String(listingPrice) : undefined,
          realtorName: realtorInfo.name,
          realtorEmail: realtorInfo.email,
          realtorCompany: realtorInfo.company,
          loName,
          hasSignature: hasSignature(),
          realtorResearch: researchOverride !== undefined ? researchOverride : agentResearch,
        }),
      });
      const data = (await res.json()) as {
        subject?: string;
        body?: string;
        error?: string;
        searched?: boolean;
      };
      if (!res.ok || data.error) {
        setError(data.error ?? "AI suggestion failed.");
        return;
      }
      if (data.subject) setSubject(data.subject);
      if (data.body) setBody(data.body);
      setAiSearched(!!data.searched);
    } catch {
      setError("AI suggestion failed. Please try again.");
    } finally {
      setAiLoading(false);
    }
  }, [tab, programs, summary, propertyAddress, listingPrice, realtorInfo, loName, agentResearch]);

  async function handleAiSuggest() {
    if (!aiPrompt.trim()) return;
    await generateEmail(aiPrompt);
  }

  const handleResearchComplete = useCallback((research: import("@/lib/redis-cache").AgentResearch | null) => {
    if (research) {
      const text = [
        research.summary,
        research.specialties.length > 0 ? `Specialties: ${research.specialties.join(", ")}` : "",
        (typeof research.reviews === "string" ? research.reviews : "") || "",
        research.personalHooks.length > 0 ? `Hooks: ${research.personalHooks.join("; ")}` : "",
      ].filter(Boolean).join("\n");
      setAgentResearch(text);

      // Auto-generate only if no preResearch (preResearch triggers via the effect below)
      if (!preResearch && tab === "realtor" && !autoGenTriggered.current) {
        autoGenTriggered.current = true;
        generateEmail(
          "Write a personalized outreach email introducing these loan programs. Use the research to personalize.",
          text,
        );
      }
    }
  }, [tab, generateEmail, preResearch]);

  // Auto-generate on mount when preResearch is available (from summary modal)
  useEffect(() => {
    if (preResearch && tab === "realtor" && !autoGenTriggered.current && !subject && !body) {
      autoGenTriggered.current = true;
      generateEmail(
        "Write a personalized outreach email introducing these loan programs. Use the research to personalize.",
        preResearch,
      );
    }
  }, [preResearch, tab, subject, body, generateEmail]);

  /** Required fields; false (with the error shown) when something's missing. */
  function checkFields(): boolean {
    if (!hasSignature()) { setSigFixOpen(true); return false; }
    if (!toEmail.trim()) { setError("Recipient email is required."); return false; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail.trim())) { setError("Invalid email address."); return false; }
    if (!subject.trim()) { setError("Subject is required."); return false; }
    return true;
  }

  // Send-time deliverability gate. Only `deliverable` sends; anything else
  // blocks and surfaces a notice. LOs can't self-override — an admin
  // allowlists a flagged address (after which it verifies as deliverable).
  async function checkDeliverable(): Promise<boolean> {
    if (skipValidation) return true;
    setVerifying(true);
    try {
      const [toResult, ccResult] = await Promise.all([
        verifyEmailForSend(toEmail.trim()),
        ccEmail.trim() ? verifyEmailForSend(ccEmail.trim()) : Promise.resolve(null),
      ]);
      let blocked = false;
      if (toResult && !isSendAllowed(toResult)) { setToBlocked(toResult); blocked = true; } else { setToBlocked(null); }
      if (ccEmail.trim() && ccResult && !isSendAllowed(ccResult)) { setCcBlocked(ccResult); blocked = true; } else { setCcBlocked(null); }
      return !blocked;
    } finally {
      setVerifying(false);
    }
  }

  /**
   * The exact Graph message the send posts: flyers shown / attached / linked,
   * optional summary, body, signature. Preview renders this same object, and
   * sending from the preview posts it unchanged.
   */
  async function buildMessage(): Promise<BuiltEmail> {
    // Prepare each flyer: an image for the ones shown in the email, a PDF for
    // the rest. If an image can't be made, that flyer goes as a PDF instead.
    const embedded: EmbeddedFlyer[] = [];
    const pdfs: { id: string; name: string; base64: string; url?: string }[] = [];
    let failed = 0;
    // What each PDF may weigh so they all fit next to the shown flyers; a
    // bigger one comes back shrunk rather than becoming a link.
    const pdfMaxBytes = pdfShareBytes(
      programsWithFlyer.length,
      programsWithFlyer.filter((p) => embedIds.includes(p.product_id!)).length,
    );
    if (programsWithFlyer.length > 0) {
      setSendProgress(`Generating ${programsWithFlyer.length} flyer(s)...`);
      const results = await Promise.allSettled(
        programsWithFlyer.map(async (p) => {
          const id = p.product_id!;
          if (embedIds.includes(id)) {
            // Several shown → each image is rendered smaller so they all fit one message.
            const imageBlob = await fetchPdf(id, "jpeg", embedIds.length > 1 ? embedImageSpec(embedIds.length).maxBytes : undefined);
            if (imageBlob) {
              return {
                kind: "image" as const,
                flyer: {
                  id,
                  title: p.name,
                  // The PDF this picture was made from, or no link at all: the
                  // portal's stock flyer has no property or realtor on it.
                  pdfUrl: flyerLinkFor(imageBlob),
                  ...(await flyerImageFromBlob(imageBlob, blobToBase64)),
                },
              };
            }
          }
          const blob = await fetchPdf(id, "pdf", pdfMaxBytes);
          if (!blob) throw new Error(`Failed to generate ${id} flyer`);
          return { kind: "pdf" as const, pdf: { id, name: `${id}-flyer.pdf`, base64: await blobToBase64(blob), url: flyerLinkFor(blob) } };
        }),
      );
      for (const r of results) {
        if (r.status === "rejected") failed++;
        else if (r.value.kind === "image") embedded.push(r.value.flyer);
        else pdfs.push(r.value.pdf);
      }
    }

    const summaryAttachment: GraphAttachment | null =
      attachSummary && summary
        ? {
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: "program-summary.html",
            contentType: "text/html",
            contentBytes: btoa(unescape(encodeURIComponent(buildSummaryHtml(summary, programs, propertyAddress, listingPrice)))),
          }
        : null;

    // Graph takes one request of at most 4 MB: PDFs that don't fit become links.
    const used =
      embedded.reduce((n, f) => n + f.base64.length, 0) + (summaryAttachment?.contentBytes.length ?? 0);
    const { fit: attachedPdfs, overflow: linkedPdfs } = splitByBudget(pdfs, used);
    const sendBody = linkedPdfs.reduce(
      (text, pdf) => appendFlyerLink(text, pdf.url ?? portalFlyerUrl(pdf.id, getLOInfo().nmls)),
      body,
    );
    const flyerNote = describeFlyerCounts({ embedded: embedded.length, attached: attachedPdfs.length, linked: linkedPdfs.length, failed });

    // Build email body — append signature if the user has one saved
    const sig = getSignatureHtml();
    const useHtml = !!sig || embedded.length > 0;
    const emailBody = useHtml
      ? { contentType: "HTML" as const, content: buildHtmlBodyWithSignature(sendBody, sig, flyerImagesHtml(embedded)) }
      : { contentType: "Text" as const, content: sendBody };

    const attachments: GraphAttachment[] = [
      ...embedded.map(inlineFlyerAttachment),
      ...attachedPdfs.map((a) => ({
        "@odata.type": "#microsoft.graph.fileAttachment" as const,
        name: a.name,
        contentType: "application/pdf",
        contentBytes: a.base64,
      })),
      ...(summaryAttachment ? [summaryAttachment] : []),
    ];
    const message: PreviewableMessage = {
      subject,
      body: emailBody,
      toRecipients: [
        { emailAddress: { address: toEmail.trim(), name: toName.trim() || undefined } },
      ],
      ...(ccEmail.trim()
        ? { ccRecipients: [{ emailAddress: { address: ccEmail.trim() } }] }
        : {}),
      attachments,
    };
    return { message, flyerNote, withSig: !!sig, failed };
  }

  async function handlePreview() {
    if (previewing || sending) return;
    if (!checkFields()) return;
    setError(null);
    setPreviewError(null);
    setPreview(null);
    setPreviewing(true);
    try {
      const built = await buildMessage();
      setPreview(built);
      trackEvent("email_previewed", { recipientType: tab, programCount: programs.length, embedded: embedIds.length });
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : "Couldn't build the preview.");
    } finally {
      setSendProgress("");
    }
  }

  function closePreview() {
    setPreviewing(false);
    setPreview(null);
    setPreviewError(null);
  }

  /** Send; from the preview, `previewed` is the message shown there, posted as-is. */
  async function handleSend(previewed?: BuiltEmail) {
    if (sending) return;
    if (!checkFields()) return;
    if (!(await checkDeliverable())) { closePreview(); return; }

    setError(null);
    setSending(true);

    try {
      if (!user) await signIn();

      setSendProgress("Getting email permission...");
      const msalToken = await getMsalAccessToken(emailRequest.scopes);
      if (!msalToken) {
        setError("Could not get email permission. Please sign in again.");
        return;
      }

      const { message, flyerNote, withSig } = previewed ?? (await buildMessage());

      setSendProgress("Sending email...");
      const res = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${msalToken}`,
        },
        body: JSON.stringify({ message, saveToSentItems: true }),
      });

      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        setError(errData.error?.message ?? "Failed to send email.");
        return;
      }

      setSentFlyers(flyerNote);
      setSentWithSig(withSig);
      setSent(true);
      closePreview();
      trackEvent("email_sent", { recipientType: tab, programs: programs.map(p => p.name), property: propertyAddress, programCount: programs.length, previewed: !!previewed });

      // Record all sent emails (fire and forget)
      if (tab !== "myself") {
        const idToken = await getIdToken().catch(() => null);
        if (idToken) {
          fetch("/api/follow-up/record", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              recipientEmail: toEmail.trim(),
              recipientName: toName.trim(),
              recipientType: tab,
              subject,
              body,
              propertyAddress,
              programNames: programs.map((p) => p.name),
              followUpDays: followUpEnabled ? followUpDays : null,
              followUpMode: followUpEnabled ? followUpMode : null,
              userEmail: user?.email,
            }),
          }).catch(() => console.warn("[email-record] Recording failed (non-critical)"));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send email.");
    } finally {
      setSending(false);
      setSendProgress("");
    }
  }

  const tabs: { id: RecipientTab; label: string }[] = [
    { id: "realtor", label: "Send to Realtor" },
    { id: "borrower", label: "Send to Borrower" },
    { id: "myself", label: "Send to Myself" },
  ];

  const showNameField = tab !== "myself";

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        className="relative flex w-full max-w-lg flex-col overflow-hidden rounded-xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3.5">
          <div className="flex items-center gap-3">
            {onBackToSummary && (
              <button
                onClick={onBackToSummary}
                className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-700"
                title="Back to summary"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                  <path d="M10 4L6 8l4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Summary
              </button>
            )}
            <div>
              <span className="text-sm font-semibold text-gray-800">
                Email {programs.length} Programs
              </span>
              <span className="ml-2 text-xs text-gray-400">
                {programsWithFlyer.length} flyer(s)
              </span>
            </div>
          </div>
          <button
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-gray-100 text-gray-500 hover:bg-gray-200"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M12 4L4 12M4 4l8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="max-h-[80vh] overflow-y-auto">
          {/* Tabs */}
          <div className="flex border-b border-gray-100 px-5 pt-3">
            {tabs.map(({ id, label }) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={`mr-4 border-b-2 pb-2 text-xs font-medium transition-colors ${
                  tab === id
                    ? "border-red-600 text-red-600"
                    : "border-transparent text-gray-500 hover:text-gray-700"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="space-y-3 p-5">
            {sent ? (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-center">
                <div className="text-2xl mb-1">✓</div>
                <p className="text-sm font-medium text-emerald-800">Email sent successfully!</p>
                <p className="text-xs text-emerald-600 mt-0.5">
                  Sent to {toEmail}: {sentFlyers}.
                  {ccEmail.trim() ? ` CC: ${ccEmail.trim()}` : ""}
                  {sentWithSig ? " — with your signature." : ""}
                </p>
                <button
                  onClick={onClose}
                  className="mt-3 rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                >
                  Close
                </button>
              </div>
            ) : (
              <>
                {/* Recipient fields */}
                <div className="space-y-2">
                  {showNameField && (
                    <div>
                      <label className="mb-0.5 block text-[0.7rem] font-medium uppercase tracking-wide text-gray-500">
                        Recipient Name
                      </label>
                      <input
                        type="text"
                        value={toName}
                        onChange={(e) => setToName(e.target.value)}
                        placeholder={tab === "realtor" ? "Realtor name" : "Borrower name"}
                        className="w-full rounded-md border border-gray-200 px-3 py-1.5 text-sm text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400"
                      />
                    </div>
                  )}
                  <div ref={toFieldRef}>
                    <label className="mb-0.5 block text-[0.7rem] font-medium uppercase tracking-wide text-gray-500">
                      To Email
                    </label>
                    <input
                      type="email"
                      value={toEmail}
                      onChange={(e) => { setToEmail(e.target.value); if (toBlocked) setToBlocked(null); }}
                      readOnly={tab === "myself"}
                      placeholder="recipient@example.com"
                      className={`w-full rounded-md border ${toBlocked ? "border-red-300" : "border-gray-200"} px-3 py-1.5 text-sm text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400 ${
                        tab === "myself" ? "bg-gray-50 text-gray-500" : ""
                      }`}
                    />
                    {toBlocked && (
                      <SendBlockedNotice
                        result={toBlocked}
                        onApplySuggestion={(s) => { setToEmail(s); setToBlocked(null); }}
                        onDismiss={() => setToBlocked(null)}
                      />
                    )}
                  </div>
                  {tab !== "myself" && (
                    <div ref={ccFieldRef}>
                      <label className="mb-0.5 block text-[0.7rem] font-medium uppercase tracking-wide text-gray-500">
                        CC <span className="normal-case font-normal text-gray-400">(optional)</span>
                      </label>
                      <input
                        type="email"
                        value={ccEmail}
                        onChange={(e) => { setCcEmail(e.target.value); if (ccBlocked) setCcBlocked(null); }}
                        placeholder="cc@example.com"
                        className={`w-full rounded-md border ${ccBlocked ? "border-red-300" : "border-gray-200"} px-3 py-1.5 text-sm text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400`}
                      />
                      {ccBlocked && (
                        <SendBlockedNotice
                          result={ccBlocked}
                          onApplySuggestion={(s) => { setCcEmail(s); setCcBlocked(null); }}
                          onDismiss={() => setCcBlocked(null)}
                        />
                      )}
                    </div>
                  )}

                  {/* Agent Intel — skip if preResearch already provided from summary modal */}
                  {!preResearch && tab === "realtor" && (realtorInfo.name || realtorInfo.email || realtorInfo.company) && (
                    <AgentIntelCard
                      realtorName={realtorInfo.name}
                      realtorEmail={realtorInfo.email}
                      realtorCompany={realtorInfo.company}
                      onResearchComplete={handleResearchComplete}
                    />
                  )}
                  {preResearch && tab === "realtor" && (
                    <div className="rounded-lg border border-indigo-100 bg-indigo-50/40 px-3 py-2 flex items-center gap-2">
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-indigo-500">
                        <circle cx="8" cy="5" r="3" stroke="currentColor" strokeWidth="1.3" />
                        <path d="M2 14c0-3.3 2.7-6 6-6s6 2.7 6 6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                      </svg>
                      <span className="text-xs text-indigo-600">Agent research from summary used for personalization</span>
                    </div>
                  )}

                  <div>
                    <label className="mb-0.5 block text-[0.7rem] font-medium uppercase tracking-wide text-gray-500">
                      Subject
                    </label>
                    <input
                      type="text"
                      value={subject}
                      onChange={(e) => setSubject(e.target.value)}
                      placeholder="Email subject"
                      className="w-full rounded-md border border-gray-200 px-3 py-1.5 text-sm text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400"
                    />
                  </div>
                  {onPriceChange && (
                    <div>
                      <label className="mb-0.5 block text-[0.7rem] font-medium uppercase tracking-wide text-gray-500">
                        Property price (on flyers)
                      </label>
                      <div className="flex items-center rounded-md border border-gray-200 px-2.5 focus-within:ring-2 focus-within:ring-red-400">
                        <span className="text-sm text-gray-400">$</span>
                        <input
                          type="number"
                          value={listingPrice || ""}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            onPriceChange(Number.isFinite(v) && v > 0 ? v : null);
                          }}
                          placeholder="Listing price"
                          className="w-full bg-transparent px-1 py-1.5 text-sm tabular-nums text-gray-800 placeholder-gray-400 focus:outline-none"
                        />
                      </div>
                      <p className="mt-0.5 text-[0.7rem] text-gray-400">Correct this if the listing price is wrong — it updates the flyers and the email.</p>
                    </div>
                  )}
                  <div>
                    <label className="mb-0.5 block text-[0.7rem] font-medium uppercase tracking-wide text-gray-500">
                      Body
                    </label>
                    <textarea
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      rows={7}
                      placeholder="Email body..."
                      className="w-full rounded-md border border-gray-200 px-3 py-1.5 text-sm text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400 resize-y"
                    />
                  </div>
                </div>

                {/* AI Assist — not shown for "myself" */}
                {tab !== "myself" && (
                  <div className="rounded-lg border border-violet-200 bg-violet-50 p-3 space-y-2">
                    <p className="text-[0.7rem] font-semibold uppercase tracking-wide text-violet-700">
                      AI Assist — Gemini
                    </p>
                    <p className="text-xs text-violet-600">
                      Describe how you&apos;d like the email written. Mention &quot;research the realtor&quot; for AI to personalize using web search.
                    </p>
                    <div className="flex gap-2">
                      <textarea
                        value={aiPrompt}
                        onChange={(e) => { setAiPrompt(e.target.value); e.target.style.height = "auto"; e.target.style.height = e.target.scrollHeight + "px"; }}
                        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleAiSuggest(); } }}
                        placeholder={
                          tab === "realtor"
                            ? 'e.g. "Research the realtor and write a personalized pitch"'
                            : 'e.g. "Friendly intro, highlight program benefits"'
                        }
                        rows={1}
                        className="flex-1 resize-none rounded-md border border-violet-200 bg-white px-2.5 py-1.5 text-xs text-gray-700 placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-violet-400"
                      />
                      <button
                        onClick={handleAiSuggest}
                        disabled={aiLoading || !aiPrompt.trim()}
                        className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-40"
                      >
                        {aiLoading ? <LoadingSpinner size="sm" /> : null}
                        {aiLoading ? "Generating..." : "Generate"}
                      </button>
                    </div>
                    {(subject || body) && !aiLoading && (
                      <div className="space-y-1">
                        <p className="text-[0.65rem] text-violet-500">
                          Subject and body updated above — edit freely before sending.
                        </p>
                        {aiSearched && (
                          <p className="inline-flex items-center gap-1 text-[0.65rem] font-medium text-emerald-600">
                            <svg width="10" height="10" viewBox="0 0 16 16" fill="none">
                              <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" />
                              <path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                            </svg>
                            AI researched the realtor to personalize this email
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Attach summary toggle — "myself" tab only, when summary exists */}
                {tab === "myself" && summary && (
                  <label className="flex items-center gap-2.5 rounded-md border border-violet-200 bg-violet-50 px-3 py-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={attachSummary}
                      onChange={(e) => setAttachSummary(e.target.checked)}
                      className="h-4 w-4 rounded border-violet-300 text-violet-600 focus:ring-violet-500"
                    />
                    <div>
                      <span className="text-xs font-medium text-violet-800">
                        Attach AI Summary
                      </span>
                      <p className="text-[0.65rem] text-violet-600">
                        Include the multi-program summary as an HTML file
                      </p>
                    </div>
                  </label>
                )}

                {/* How each flyer goes out */}
                {programsWithFlyer.length > 0 && (
                  <div className="rounded-md border border-gray-100 bg-gray-50 px-3 py-2 text-xs text-gray-600">
                    <div className="font-medium text-gray-700">Show in the email (up to {MAX_EMBEDDED_FLYERS})</div>
                    <p className="mt-0.5 text-[0.7rem] text-gray-400">
                      Flyers you don&rsquo;t pick here are attached as PDFs.
                    </p>
                    <div className="mt-1.5 space-y-1">
                      {programsWithFlyer.map((p) => {
                        const id = p.product_id!;
                        const on = embedIds.includes(id);
                        const full = !on && embedIds.length >= MAX_EMBEDDED_FLYERS;
                        return (
                          <label key={id} className={`flex items-center gap-2 ${full ? "cursor-not-allowed text-gray-400" : "cursor-pointer"}`}>
                            <input
                              type="checkbox"
                              checked={on}
                              disabled={full}
                              onChange={() => setEmbedChoice(toggleEmbedId(embedIds, id))}
                              className="accent-red-600"
                            />
                            <span className="min-w-0 flex-1 truncate">{p.name}</span>
                            <span className="shrink-0 text-[0.65rem] text-gray-400">{on ? "In the email" : "PDF"}</span>
                          </label>
                        );
                      })}
                    </div>
                    {embedIds.length === programsWithFlyer.length && mentionsAttachment(body) && (
                      <p className="mt-1.5 text-amber-700">
                        Your message says &ldquo;attached&rdquo;, but the flyers will be shown in the email. You may want to reword it.
                      </p>
                    )}
                  </div>
                )}

                {/* Signature status */}
                {sigOk ? (
                  <div className="flex items-center justify-between rounded-md border border-emerald-100 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">
                    <div className="flex items-center gap-2">
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                        <path d="M13.3 4.3L6 11.6 2.7 8.3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                      Your signature + company disclaimer will be attached
                    </div>
                    <button
                      onClick={() => setSigFixOpen(true)}
                      className="rounded border border-emerald-200 bg-white px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-50 transition-colors"
                    >
                      Review
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                    <div className="flex items-center gap-2">
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                        <path d="M8 1a7 7 0 100 14A7 7 0 008 1zM7 4h2v5H7V4zm0 6h2v2H7v-2z" fill="currentColor" />
                      </svg>
                      Email signature required.
                    </div>
                    <button
                      onClick={() => setSigFixOpen(true)}
                      className="rounded bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 transition-colors"
                    >
                      Fix
                    </button>
                  </div>
                )}

                {error && (
                  <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2">
                    {error}
                  </p>
                )}

                {/* Actions */}
                <div className="flex items-center justify-between pt-1">
                  {tab !== "myself" ? (
                    <FollowUpToggle
                      enabled={followUpEnabled}
                      days={followUpDays}
                      mode={followUpMode}
                      onToggle={setFollowUpEnabled}
                      onDaysChange={setFollowUpDays}
                      onModeChange={setFollowUpMode}
                    />
                  ) : <div />}
                  <div className="flex items-center gap-3">
                    <button
                      onClick={onClose}
                      className="text-xs text-gray-400 hover:text-gray-600"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handlePreview}
                      disabled={sending || verifying || previewing}
                      className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      title="See the whole email — body, flyers, signature and attachments — before it goes out"
                    >
                      Preview
                    </button>
                    <button
                      onClick={() => handleSend()}
                      disabled={sending || verifying}
                      className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      {(sending || verifying) && <LoadingSpinner size="sm" />}
                      {verifying ? "Verifying…" : sending ? sendProgress || "Sending..." : "Send Email"}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    {previewing && (
        <EmailPreviewModal
          message={preview?.message ?? null}
          from={user?.email ?? undefined}
          loading={!preview}
          error={previewError}
          notes={preview ? [`Flyers: ${preview.flyerNote}.`] : []}
          warnings={preview ? [
            ...(preview.failed ? [`${preview.failed} flyer${preview.failed > 1 ? "s" : ""} couldn't be generated and ${preview.failed > 1 ? "are" : "is"} left out.`] : []),
            ...(mentionsAttachment(body) && !preview.message.attachments?.some((a) => !a.isInline)
              ? ["Your message says \u201cattached\u201d, but nothing is attached as a file."]
              : []),
          ] : []}
          onClose={closePreview}
          onSend={preview ? () => handleSend(preview) : undefined}
          sending={sending || verifying}
        />
      )}
    {sigFixOpen && (
        <SignatureFixModal
          onClose={() => setSigFixOpen(false)}
          onSaved={() => { setSigOk(true); setSigFixOpen(false); setError(null); }}
        />
      )}
    </div>
  );
}
