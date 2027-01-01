"use client";
import { useId } from "react";

// The F-Minus logo (designed by William Hu): a green "F" with a diagonal stroke through it, on a
// cream rounded tile, with the green fading lighter toward the bottom-right. Drawn as a vector so
// it stays crisp at every size. Gradient ids come from useId so several copies on a page never clash.
export const FM_GLYPH =
  "M438 302 L975 302 L975 410 L560 410 L757 665 L940 665 L940 750 L822 750 L945 910 L840 940 L697 750 L508 750 L498 970 L358 1005 L432 310 Z M515 515 L632 665 L512 665 Z";
export const FM_GREEN = "#1d7a66";
export const FM_CREAM = "#fbf9f0";
/** CSS background for a cream tile with the soft green glow in the bottom-right corner. */
export const FM_TILE_BG = "radial-gradient(circle at 80% 85%, #e6f1de 0%, #fbf9f0 60%)";

/** `crop` trims the viewBox to the glyph (no tile padding) — used on the 3D tile faces. */
export default function FMinusLogo({ size = 34, tile = true, crop = false, className, style }: { size?: number | string; tile?: boolean; crop?: boolean; className?: string; style?: React.CSSProperties }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg className={className} width={size} height={size} viewBox={crop ? "300 260 700 790" : "100 100 1054 1054"} aria-hidden="true" style={{ display: "block", flexShrink: 0, ...style }}>
      <defs>
        <linearGradient id={id + "g"} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1c7763" />
          <stop offset="0.7" stopColor="#1d7b66" />
          <stop offset="1" stopColor="#34a07f" />
        </linearGradient>
        <radialGradient id={id + "t"} cx="0.8" cy="0.85" r="0.6">
          <stop offset="0" stopColor="#e6f1de" />
          <stop offset="1" stopColor={FM_CREAM} />
        </radialGradient>
      </defs>
      {tile && !crop && <rect x="107" y="107" width="1040" height="1040" rx="232" fill={`url(#${id}t)`} stroke="rgba(0,0,0,0.10)" strokeWidth="14" />}
      <path transform={crop ? undefined : "matrix(0.9 0 0 0.9 62.7 62.7)"} d={FM_GLYPH} fill={`url(#${id}g)`} fillRule="evenodd" stroke={`url(#${id}g)`} strokeWidth="6" strokeLinejoin="round" />
    </svg>
  );
}
