"use client";
import { useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "../../lib/clipboard";

export function DocsCodeBlock({ code }: { code: string }) {
  const [status, setStatus] = useState("");
  const [copying, setCopying] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  async function copy() {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setCopying(true);
    const copied = await copyTextToClipboard(
      code,
      navigator.clipboard?.writeText
        ? (text) => navigator.clipboard.writeText(text)
        : undefined,
    );
    setCopying(false);
    setStatus(
      copied
        ? "Copied code."
        : "Copy failed. Select the code and copy it manually.",
    );
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      setStatus("");
    }, 2500);
  }
  return (
    <div className="docs-code-block">
      <pre>
        <code>{code}</code>
      </pre>
      <button type="button" onClick={copy} disabled={copying}>
        {copying ? "Copying..." : "Copy code"}
      </button>
      <span role="status" aria-live="polite">
        {status}
      </span>
    </div>
  );
}
