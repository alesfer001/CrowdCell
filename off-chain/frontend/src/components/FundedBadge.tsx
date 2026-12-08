interface FundedBadgeProps {
  count?: number | null;
  /** Extra classes for the badge, e.g. a text size where the surrounding text doesn't set one */
  className?: string;
}

/** Creator reputation: campaigns funded under the creator's Vellum DID, shown only when there is at least one */
export function FundedBadge({ count, className = "" }: FundedBadgeProps) {
  if (!count) return null;
  const label = `${count} campaign${count === 1 ? "" : "s"} by this creator reached ${count === 1 ? "its" : "their"} goal on CrowdCell (Vellum claims on the creator's DID; backers may include the creator)`;
  return (
    <span
      title={label}
      className={`ml-1.5 inline-block px-1.5 rounded border border-ok/40 text-ok whitespace-nowrap ${className}`}
    >
      <span aria-hidden="true">✓ {count} funded</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
