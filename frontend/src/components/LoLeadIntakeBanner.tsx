"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { useAuth } from "@/contexts/AuthContext";
import { trackEvent } from "@/lib/posthog";

/**
 * Top-of-page strip for LO sessions: their own High Net Worth lead-intake
 * (program-fit survey) link with its QR code in view, ready to show a client
 * or a realtor at an open house. Same link as the portal's My Leads → High
 * Net Worth "Your link"; every submission lands in that LO's leads.
 *
 * Partners see their LO's link in PartnerLeadIntakeBanner instead. Renders
 * nothing while loading or when the LO has no NMLS on file.
 */

const LEADS_URL = "https://mlo.joingmcc.com/leads";

type LeadLink = { name: string; nmls: string; surveyUrl: string | null };

let _cached: LeadLink | null = null;

export default function LoLeadIntakeBanner() {
  const { user, getIdToken } = useAuth();
  const isLo = !!user && user.role !== "partner";
  const [link, setLink] = useState<LeadLink | null>(_cached);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);

  useEffect(() => {
    if (!isLo || _cached) return;
    let cancelled = false;
    // Ask with this render's own token. authedFetch reads the token through a
    // getter the auth provider re-registers in an effect that runs AFTER this
    // one, so on the render where the login first appears it still has none
    // and the request went out unsigned (401, strip never shown).
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/lo/lead-link", { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) return;
        const data = (await res.json()) as LeadLink;
        _cached = data;
        if (!cancelled) setLink(data);
      } catch {
        /* the strip is a nicety: no link, no strip */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isLo, getIdToken]);

  const url = isLo ? (link?.surveyUrl ?? null) : null;

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    QRCode.toDataURL(url, { width: 480, margin: 1, color: { dark: "#111827", light: "#ffffff" } })
      .then((d) => {
        if (!cancelled) setQr(d);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (!url || !link) return null;
  const display = url.replace(/^https?:\/\//, "");
  const fileName = `gmcc-lead-survey-qr-${link.nmls || "lo"}.png`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      trackEvent("lo_lead_link_copied");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard unavailable: the link is still visible to select */
    }
  };

  const toggleQr = () => {
    setQrOpen((v) => !v);
    if (!qrOpen) trackEvent("lo_lead_qr_opened");
  };

  return (
    <div className="border-b border-red-100 bg-gradient-to-r from-red-50 to-rose-50">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={toggleQr}
            aria-expanded={qrOpen}
            title={qrOpen ? "Hide the large QR code" : "Show the QR code larger"}
            className="shrink-0 rounded-md border border-red-200 bg-white p-0.5 transition-shadow hover:shadow-md"
          >
            {qr ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={qr} alt="QR code for your lead survey" className="h-12 w-12" />
            ) : (
              <span className="block h-12 w-12 animate-pulse rounded bg-red-50" />
            )}
          </button>
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-x-2 text-sm text-gray-800">
              <span className="inline-flex shrink-0 items-center rounded-full bg-red-600 px-2 py-0.5 text-[0.65rem] font-bold uppercase tracking-wide text-white">
                Your lead QR
              </span>
              <span className="font-semibold">High Net Worth lead survey</span>
            </p>
            <p className="mt-0.5 min-w-0 text-xs text-gray-600">
              <span className="hidden sm:inline">A client scans it, answers 2 minutes of questions, and lands in your leads. </span>
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackEvent("lo_lead_link_opened")}
                className="break-all font-medium text-red-700 underline decoration-red-300 underline-offset-2 hover:text-red-800"
              >
                {display}
              </a>
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void copy()}
            className="inline-flex items-center rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100"
          >
            {copied ? "Copied!" : "Copy link"}
          </button>
          <button
            type="button"
            onClick={toggleQr}
            aria-expanded={qrOpen}
            className="inline-flex items-center rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100"
          >
            {qrOpen ? "Hide QR" : "Enlarge QR"}
          </button>
          <a
            href={LEADS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden text-xs font-medium text-red-700 underline underline-offset-2 hover:text-red-800 sm:inline"
          >
            My leads
          </a>
        </div>
        {qrOpen && (
          <div className="flex w-full items-center gap-4 border-t border-red-100 pt-2.5">
            {qr ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={qr} alt="QR code for your lead survey" className="h-40 w-40 rounded-lg border border-gray-200 bg-white" />
            ) : (
              <div className="h-40 w-40 animate-pulse rounded-lg bg-white/70" />
            )}
            <div className="text-xs text-gray-600">
              <p className="font-medium text-gray-800">Point a phone camera at this to open your survey.</p>
              <p className="mt-0.5">Good for open houses and in-person meetings. Every submission is attributed to you.</p>
              {qr && (
                <a href={qr} download={fileName} className="mt-1.5 inline-block font-medium text-red-700 underline underline-offset-2">
                  Download QR
                </a>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
