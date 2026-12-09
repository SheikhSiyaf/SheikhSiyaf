// The Nusuh Books mark (from the approved logo file): a white N on a teal rounded tile, the amber dot above its right stem, over a ledger line.
// Drawn as SVG so it stays sharp at any size and follows light and dark mode through the theme colours.

/** The mark on its own: the N standing on a ledger line, with the amber dot, on a rounded tile (the approved logo). `size` is the drawn width and height in pixels. */
export function NusuhMark({ size = 30, title }: { size?: number; title?: string }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 200 200" fill="none"
      role={title ? 'img' : 'presentation'} aria-hidden={title ? undefined : true} aria-label={title}>
      {title && <title>{title}</title>}
      <rect className="mark-tile" width="200" height="200" rx="46" />
      <path d="M 66 128 V 56 L 134 128 V 56" stroke="#fff" strokeWidth="16" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="134" cy="56" r="8" fill="#f5b942" />
      <line x1="58" y1="150" x2="142" y2="150" stroke="#fff" strokeOpacity=".55" strokeWidth="5" strokeLinecap="round" />
    </svg>
  );
}

/** The mark with "Nusuh Books" beside it, for the top of the sidebar. */
export function BrandMark({ name, subtitle }: { name: string; subtitle?: string }) {
  return (
    <div className="brand">
      <NusuhMark size={44} />
      <span className="brand-words">
        <b>{name}</b>
        {subtitle && <span>{subtitle}</span>}
      </span>
    </div>
  );
}
