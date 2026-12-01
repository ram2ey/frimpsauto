"use client";

import { useEffect, useState } from "react";
import { CircleCheck, CircleX, X } from "lucide-react";

const COOKIE = "frimps_flash";
const SUCCESS_MS = 5000;

type Flash = { message: string; kind: "success" | "error"; at: number };

function parse(raw: string | undefined): Flash | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(decodeURIComponent(raw)) as { message?: unknown; kind?: unknown; at?: unknown };
    if (typeof value.message !== "string") return null;
    return { message: value.message, kind: value.kind === "success" ? "success" : "error", at: Number(value.at) || 0 };
  } catch {
    return null;
  }
}

/**
 * Shows the result left by a server action (see lib/action.ts) and clears it.
 * Errors stay until dismissed; successes fade after a few seconds.
 */
export function FlashMessage({ raw }: { raw?: string }) {
  const flash = parse(raw);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  useEffect(() => {
    if (raw) document.cookie = `${COOKIE}=; Max-Age=0; path=/`;
  }, [raw]);

  useEffect(() => {
    if (flash?.kind !== "success") return;
    const timer = setTimeout(() => setDismissedAt(flash.at), SUCCESS_MS);
    return () => clearTimeout(timer);
  }, [flash?.kind, flash?.at]);

  if (!flash || dismissedAt === flash.at) return null;
  const ok = flash.kind === "success";
  const Icon = ok ? CircleCheck : CircleX;
  return (
    <div className={`flash-message flash-${flash.kind}`} role={ok ? "status" : "alert"} aria-live={ok ? "polite" : "assertive"}>
      <Icon size={18} aria-hidden="true" className="flash-icon" />
      <span style={{ flex: 1 }}>
        <span className="sr-only">{ok ? "Done: " : "Not saved: "}</span>
        {flash.message}
      </span>
      <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setDismissedAt(flash.at)}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
