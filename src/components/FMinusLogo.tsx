// The F-Minus logo (designed by William Hu): a green "F" with a diagonal stroke through it, on a
// cream rounded tile. Drawn as a vector so it stays crisp at every size. Solid colours (no SVG
// gradients) so several copies on one page never fight over gradient ids.
export const FM_GLYPH =
  "M438 302 L975 302 L975 410 L560 410 L757 665 L940 665 L940 750 L822 750 L945 910 L840 940 L697 750 L508 750 L498 970 L358 1005 L432 310 Z M515 515 L632 665 L512 665 Z";
export const FM_GREEN = "#1d7a66";
export const FM_CREAM = "#fbf9f0";

export default function FMinusLogo({ size = 34, tile = true, className, style }: { size?: number; tile?: boolean; className?: string; style?: React.CSSProperties }) {
  return (
    <svg className={className} width={size} height={size} viewBox="100 100 1054 1054" aria-hidden="true" style={{ display: "block", flexShrink: 0, ...style }}>
      {tile && <rect x="107" y="107" width="1040" height="1040" rx="232" fill={FM_CREAM} stroke="rgba(0,0,0,0.10)" strokeWidth="14" />}
      <path d={FM_GLYPH} fill={FM_GREEN} fillRule="evenodd" stroke={FM_GREEN} strokeWidth="6" strokeLinejoin="round" />
    </svg>
  );
}
