import React from "react";

/** Canonical Open Press paths from assets/brand/open-press-duotone.svg. */
export const VibressBrandMark: React.FC<{ className?: string }> = ({ className }) => (
  <svg viewBox="0 0 64 64" aria-hidden="true" focusable="false" className={`vibress-brand-mark shrink-0 ${className ?? "size-6"}`}>
    <path fill="currentColor" d="M14 8H41Q43 8 43 10V18Q43 20 41 20H20Q18 20 18 22V42Q18 44 20 44H47Q49 44 49 46V54Q49 56 47 56H14Q6 56 6 48V16Q6 8 14 8Z" />
    <path className="vibress-brand-mark-content" d="M30 25H56Q58 25 58 27V32Q58 34 56 34H48V37Q48 39 46 39H30Q28 39 28 37V27Q28 25 30 25Z" />
  </svg>
);
