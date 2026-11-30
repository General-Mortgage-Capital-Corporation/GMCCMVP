"use client";

import { useState, useEffect, useCallback, useRef } from "react";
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
import { MAX_ATTACH_BYTES, appendFlyerLink, mentionsAttachment, portalFlyerUrl } from "@/lib/email/attachment-policy";
import {
  flyerImageFromBlob,
  flyerLinkFor,
  flyerImagesHtml,
  inlineFlyerAttachment,
  splitByBudget,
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
}

type RecipientTab = "myself" | "realtor" | "borrower";

interface EmailModalProps {
  programName: string;
  productId: string;
  propertyAddress?: string;
  listingPrice?: number;
  realtorInfo: RealtorInfo;
  onClose: () => void;
  /** Resolves to a PDF blob — called lazily on Send */
  /** maxBytes: shrink the PDF to fit when it is bigger (it is being attached). */
  fetchPdf: (format?: "pdf" | "jpeg", maxBytes?: number) => Promise<Blob | null>;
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

function autoPropertyBody(
  programName: string,
  propertyAddress: string,
  listingPrice: number | undefined,
  realtorName: string,
): string {
  const price = listingPrice ? `$${listingPrice.toLocaleString()}` : "N/A";
  return [
    "Saving this for my records — flagging this property as a potential match for the " + programName + " program.",
    "",
    "Property Details:",
    `  • Address: ${propertyAddress || "N/A"}`,
    `  • Listing Price: ${price}`,
    `  • Program: ${programName}`,
    ...(realtorName ? [`  • Listing Agent: ${realtorName}`] : []),
    "",
    "The program flyer is included for quick reference.",
  ].join("\n");
}

export default function EmailModal({
  programName,
  productId,
  propertyAddress,
  listingPrice,
  realtorInfo,
  onClose,
  fetchPdf,
}: EmailModalProps) {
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
  const [sentWithSig, setSentWithSig] = useState(false);
  const [flyerMode, setFlyerMode] = useState<"embed" | "attach">("embed");
  const [sentFlyer, setSentFlyer] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpDays, setFollowUpDays] = useState(3);
  const [followUpMode, setFollowUpMode] = useState<"remind" | "auto-send">("remind");
  const [agentResearch, setAgentResearch] = useState<string | null>(null);
  const [sigFixOpen, setSigFixOpen] = useState(false);
  const [sigOk, setSigOk] = useState(() => hasSignature());
  // Preview: open while `previewing`; `preview` is the built message (null while building).
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<BuiltEmail | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const loName = user?.displayName || user?.email || "Loan Officer";

  // Send-time deliverability blockers (Bouncer w/ Firestore cache). We never
  // verify on input change — only when the user actually clicks Send — to
  // keep credit consumption minimal. State below holds the most recent
  // failed result so the inline notice persists until the user edits the
  // address (which clears the corresponding state).
  const skipValidation = tab === "myself";
  const [verifying, setVerifying] = useState(false);
  const [toBlocked, setToBlocked] = useState<DeliverabilityResult | null>(null);
  const [ccBlocked, setCcBlocked] = useState<DeliverabilityResult | null>(null);
  const toFieldRef = useRef<HTMLDivElement | null>(null);
  const ccFieldRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll to the blocked field so the user sees the inline warning —
  // the Send button lives at the bottom of the modal, so without this the
  // warning could end up off-screen. `to` wins over `cc` since fixing the
  // primary recipient often resolves both.
  useEffect(() => {
    const target = toBlocked ? toFieldRef.current : ccBlocked ? ccFieldRef.current : null;
    if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [toBlocked, ccBlocked]);

  // Populate fields when tab, user, or realtor info changes
  // Using primitive fields from realtorInfo to avoid object-reference instability
  const realtorEmail = realtorInfo.email;
  const realtorName = realtorInfo.name;
  useEffect(() => {
    setError(null);
    setSent(false);
    setCcEmail("");
    if (tab === "myself") {
      setToEmail(user?.email ?? "");
      setToName(loName);
      setSubject(`Property Flyer: ${propertyAddress ?? programName}`);
      setBody(autoPropertyBody(programName, propertyAddress ?? "", listingPrice, realtorName));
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
      const res = await authedFetch("/api/suggest-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipientType: tab,
          userPrompt: prompt,
          programName,
          propertyAddress,
          listingPrice: listingPrice ? String(listingPrice) : undefined,
          realtorName: realtorInfo.name,
          realtorEmail: realtorInfo.email,
          loName,
          hasSignature: hasSignature(),
          realtorResearch: researchOverride !== undefined ? researchOverride : agentResearch,
        }),
      });
      const data = await res.json() as { subject?: string; body?: string; error?: string };
      if (!res.ok || data.error) {
        setError(data.error ?? "AI suggestion failed.");
        return;
      }
      if (data.subject) setSubject(data.subject);
      if (data.body) setBody(data.body);
    } catch {
      setError("AI suggestion failed. Please try again.");
    } finally {
      setAiLoading(false);
    }
  }, [tab, programName, propertyAddress, listingPrice, realtorInfo, loName, agentResearch]);

  async function handleAiSuggest() {
    if (!aiPrompt.trim()) return;
    await generateEmail(aiPrompt);
  }

  // Auto-generate email when research completes for realtor tab
  const handleResearchComplete = useCallback((research: import("@/lib/redis-cache").AgentResearch | null) => {
    if (research) {
      const summary = [
        research.summary,
        research.specialties.length > 0 ? `Specialties: ${research.specialties.join(", ")}` : "",
        (typeof research.reviews === "string" ? research.reviews : "") || "",
        research.personalHooks.length > 0 ? `Hooks: ${research.personalHooks.join("; ")}` : "",
      ].filter(Boolean).join("\n");
      setAgentResearch(summary);
    }
  }, []);

  // Single-program email: no auto-generate, user prompts themselves
  // Research is still available and passed to AI when user does prompt

  /** Required fields; false (with the error shown) when something's missing. */
  function checkFields(): boolean {
    if (!hasSignature()) { setSigFixOpen(true); return false; }
    if (!toEmail.trim()) { setError("Recipient email is required."); return false; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail.trim())) { setError("Invalid email address."); return false; }
    if (!subject.trim()) { setError("Subject is required."); return false; }
    return true;
  }

  /**
   * Send-time deliverability gate. Only `deliverable` sends; anything else
   * blocks and surfaces a notice. LOs can't self-override — an admin
   * allowlists a flagged address (after which it verifies as deliverable and
   * sends for everyone). Self-sends skip the check since the LO's own address
   * is presumed valid.
   */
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
   * The exact Graph message the send posts — flyer (shown, attached or
   * linked), body, signature, recipients. Preview renders this same object,
   * and sending from the preview posts it unchanged. Null when the flyer
   * couldn't be made (fetchPdf sets its own error).
   */
  async function buildMessage(): Promise<BuiltEmail | null> {
    const pdfUrl = portalFlyerUrl(productId, getLOInfo().nmls);

    // Show the flyer in the email when asked to; if the image can't be made,
    // the PDF still goes out and the confirmation says so.
    let embedded: EmbeddedFlyer | null = null;
    if (flyerMode === "embed") {
      const imageBlob = await fetchPdf("jpeg");
      if (imageBlob) {
        // Link the picture to the PDF it was made from, or to nothing: the
        // portal's stock flyer has no property or realtor on it.
        embedded = { id: productId, title: programName, pdfUrl: flyerLinkFor(imageBlob), ...(await flyerImageFromBlob(imageBlob, blobToBase64)) };
      }
    }

    let attachments: GraphAttachment[];
    let sendBody = body;
    let flyerNote: string;
    if (embedded) {
      attachments = [inlineFlyerAttachment(embedded)];
      flyerNote = "The flyer is shown in the email.";
    } else {
      const pdfBlob = await fetchPdf("pdf", MAX_ATTACH_BYTES);
      if (!pdfBlob) return null; // fetchPdf sets its own error
      const base64Pdf = await blobToBase64(pdfBlob);
      const fellBack = flyerMode === "embed" ? "It couldn't be shown in the email, so " : "";
      if (splitByBudget([{ base64: base64Pdf }], 0).fit.length) {
        attachments = [
          {
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: `${productId}-flyer.pdf`,
            contentType: "application/pdf",
            contentBytes: base64Pdf,
          },
        ];
        flyerNote = fellBack ? `${fellBack}the flyer is attached as a PDF.` : "The flyer is attached as a PDF.";
      } else {
        attachments = [];
        sendBody = appendFlyerLink(body, flyerLinkFor(pdfBlob) ?? pdfUrl);
        flyerNote = fellBack
          ? `${fellBack}the flyer is linked (too large to attach).`
          : "The flyer is linked (too large to attach).";
      }
    }

    // Build email body — append signature if the user has one saved
    const sig = getSignatureHtml();
    const useHtml = !!sig || !!embedded;
    const emailBody = useHtml
      ? {
          contentType: "HTML" as const,
          content: buildHtmlBodyWithSignature(sendBody, sig, embedded ? flyerImagesHtml([embedded]) : ""),
        }
      : { contentType: "Text" as const, content: sendBody };

    const message: PreviewableMessage = {
      subject,
      body: emailBody,
      toRecipients: [
        { emailAddress: { address: toEmail.trim(), name: toName.trim() || undefined } },
      ],
      ...(ccEmail.trim() ? { ccRecipients: [{ emailAddress: { address: ccEmail.trim() } }] } : {}),
      attachments,
    };
    return { message, flyerNote, withSig: !!sig };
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
      if (!built) { setPreviewError("The flyer couldn't be generated. Try again in a moment."); return; }
      setPreview(built);
      trackEvent("email_previewed", { recipientType: tab, program: programName, flyerMode });
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : "Couldn't build the preview.");
    }
  }

  function closePreview() {
    setPreviewing(false);
    setPreview(null);
    setPreviewError(null);
  }

  /** Send; from the preview, `previewed` is the message shown there, posted as-is. */
  async function handleSend(previewed?: BuiltEmail) {
    if (sending) return; // guard against double-submission
    if (!checkFields()) return;
    if (!(await checkDeliverable())) { closePreview(); return; }

    setError(null);
    setSending(true);

    try {
      // Ensure signed in
      if (!user) await signIn();

      const msalToken = await getMsalAccessToken(emailRequest.scopes);
      if (!msalToken) {
        setError("Could not get email permission. Please sign in again.");
        return;
      }

      const built = previewed ?? (await buildMessage());
      if (!built) return;
      const { message, flyerNote, withSig } = built;

      const res = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${msalToken}`,
        },
        body: JSON.stringify({ message, saveToSentItems: true }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({})) as { error?: { message?: string } };
        setError(errData.error?.message ?? "Failed to send email.");
        return;
      }

      setSentFlyer(flyerNote);
      setSentWithSig(withSig);
      setSent(true);
      closePreview();
      trackEvent("email_sent", { recipientType: tab, program: programName, property: propertyAddress, previewed: !!previewed });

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
              programNames: [programName],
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
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        className="relative flex w-full max-w-2xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3.5">
          <span className="text-base font-semibold text-gray-800">
            Email Flyer — {programName}
          </span>
          <button
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-gray-100 text-gray-500 hover:bg-gray-200"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M12 4L4 12M4 4l8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="overflow-y-auto max-h-[80vh]">
          {/* Tabs */}
          <div className="flex border-b border-gray-100 px-5 pt-3">
            {tabs.map(({ id, label }) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={`mr-4 border-b-2 pb-2 text-sm font-medium transition-colors ${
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
                <p className="text-base font-medium text-emerald-800">Email sent successfully!</p>
                <p className="text-sm text-emerald-600 mt-0.5">
                  Sent to {toEmail}{ccEmail.trim() ? ` (CC: ${ccEmail.trim()})` : ""}{sentWithSig ? " — with your signature attached" : ""}. {sentFlyer}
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
                      <label className="mb-0.5 block text-xs font-medium uppercase tracking-wide text-gray-500">
                        Recipient Name
                      </label>
                      <input
                        type="text"
                        value={toName}
                        onChange={(e) => setToName(e.target.value)}
                        placeholder={tab === "realtor" ? "Realtor name" : "Borrower name"}
                        className="w-full rounded-md border border-gray-200 px-3.5 py-2 text-base text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400"
                      />
                    </div>
                  )}
                  <div ref={toFieldRef}>
                    <label className="mb-0.5 block text-xs font-medium uppercase tracking-wide text-gray-500">
                      To Email
                    </label>
                    <input
                      type="email"
                      value={toEmail}
                      onChange={(e) => { setToEmail(e.target.value); if (toBlocked) setToBlocked(null); }}
                      readOnly={tab === "myself"}
                      placeholder="recipient@example.com"
                      className={`w-full rounded-md border ${toBlocked ? "border-red-300" : "border-gray-200"} px-3.5 py-2 text-base text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400 ${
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
                      <label className="mb-0.5 block text-xs font-medium uppercase tracking-wide text-gray-500">
                        CC <span className="normal-case font-normal text-gray-400">(optional)</span>
                      </label>
                      <input
                        type="email"
                        value={ccEmail}
                        onChange={(e) => { setCcEmail(e.target.value); if (ccBlocked) setCcBlocked(null); }}
                        placeholder="cc@example.com"
                        className={`w-full rounded-md border ${ccBlocked ? "border-red-300" : "border-gray-200"} px-3.5 py-2 text-base text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400`}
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

                  {/* Agent Intel — auto-research when realtor tab is active */}
                  {tab === "realtor" && (realtorInfo.name || realtorInfo.email || realtorInfo.company) && (
                    <AgentIntelCard
                      realtorName={realtorInfo.name}
                      realtorEmail={realtorInfo.email}
                      realtorCompany={realtorInfo.company}
                      onResearchComplete={handleResearchComplete}
                    />
                  )}

                  <div>
                    <label className="mb-0.5 block text-xs font-medium uppercase tracking-wide text-gray-500">
                      Subject
                    </label>
                    <input
                      type="text"
                      value={subject}
                      onChange={(e) => setSubject(e.target.value)}
                      placeholder="Email subject"
                      className="w-full rounded-md border border-gray-200 px-3.5 py-2 text-base text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400"
                    />
                  </div>
                  <div>
                    <label className="mb-0.5 block text-xs font-medium uppercase tracking-wide text-gray-500">
                      Body
                    </label>
                    <textarea
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      rows={8}
                      placeholder="Email body..."
                      className="w-full rounded-md border border-gray-200 px-3.5 py-2 text-base leading-relaxed text-gray-800 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-red-400 resize-y"
                    />
                  </div>
                </div>

                {/* AI Assist — not shown for "myself" (auto-generated) */}
                {tab !== "myself" && (
                  <div className="rounded-lg border border-violet-200 bg-violet-50 p-3 space-y-2">
                    <p className="text-xs font-semibold uppercase tracking-wide text-violet-700">
                      AI Assist — Gemini
                    </p>
                    <p className="text-sm text-violet-600">
                      Describe how you&apos;d like the email written (tone, focus, length, etc.)
                    </p>
                    <div className="flex gap-2">
                      <textarea
                        value={aiPrompt}
                        onChange={(e) => { setAiPrompt(e.target.value); e.target.style.height = "auto"; e.target.style.height = e.target.scrollHeight + "px"; }}
                        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleAiSuggest(); } }}
                        placeholder={
                          tab === "realtor"
                            ? 'e.g. "Short intro, highlight the grant benefit"'
                            : 'e.g. "Friendly, explain the program briefly"'
                        }
                        rows={1}
                        className="flex-1 resize-none rounded-md border border-violet-200 bg-white px-3 py-2 text-sm text-gray-700 placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-violet-400"
                      />
                      <button
                        onClick={handleAiSuggest}
                        disabled={aiLoading || !aiPrompt.trim()}
                        className="inline-flex items-center gap-1.5 rounded-md bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-700 disabled:opacity-40"
                      >
                        {aiLoading ? <LoadingSpinner size="sm" /> : null}
                        {aiLoading ? "Generating…" : "Generate"}
                      </button>
                    </div>
                    {(subject || body) && !aiLoading && (
                      <p className="text-[0.65rem] text-violet-500">
                        Subject and body updated above — edit freely before sending.
                      </p>
                    )}
                  </div>
                )}

                {/* How the flyer goes out */}
                <div className="rounded-md border border-gray-100 bg-gray-50 px-3.5 py-2.5 text-sm text-gray-600">
                  <div className="mb-1.5 font-medium text-gray-700">Flyer</div>
                  <div className="flex flex-col gap-1.5 sm:flex-row sm:gap-5">
                    <label className="flex cursor-pointer items-center gap-2">
                      <input type="radio" name="flyer-mode" checked={flyerMode === "embed"} onChange={() => setFlyerMode("embed")} className="accent-red-600" />
                      Show in the email
                    </label>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input type="radio" name="flyer-mode" checked={flyerMode === "attach"} onChange={() => setFlyerMode("attach")} className="accent-red-600" />
                      Attach as PDF
                    </label>
                  </div>
                  {flyerMode === "embed" && mentionsAttachment(body) && (
                    <p className="mt-1.5 text-xs text-amber-700">
                      Your message says &ldquo;attached&rdquo;, but the flyer will be shown in the email. You may want to reword it.
                    </p>
                  )}
                </div>

                {/* Signature status */}
                {sigOk ? (
                  <div className="flex items-center justify-between rounded-md border border-emerald-100 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-700">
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
                  <div className="flex items-center justify-between rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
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
                      className="text-sm text-gray-400 hover:text-gray-600"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handlePreview}
                      disabled={sending || verifying || previewing}
                      className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      title="See the whole email — body, flyer, signature and attachments — before it goes out"
                    >
                      Preview
                    </button>
                    <button
                      onClick={() => handleSend()}
                      disabled={sending || verifying}
                      className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-5 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      {(sending || verifying) && <LoadingSpinner size="sm" />}
                      {verifying ? "Verifying…" : sending ? "Sending…" : "Send Email"}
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
          notes={preview ? [preview.flyerNote] : []}
          warnings={preview && mentionsAttachment(body) && !preview.message.attachments?.some((a) => !a.isInline)
            ? ["Your message says \u201cattached\u201d, but nothing is attached as a file."]
            : []}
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
