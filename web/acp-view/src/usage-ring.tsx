// The field's context gauge and spend (the ring, its figures beside it): the ACP view's, and a
// project page's from its run's usage (record-page.ts pageUsage), drawn by this one component.
import { contextPercent, usageText, usageTitle, type SessionUsage } from "./usage";

export function Usage({ usage, className, title, text: shownText }: { usage: SessionUsage; className?: string; title?: string; text?: string }) {
  const percent = contextPercent(usage);
  const text = shownText ?? usageText(usage);
  if (!text) return null;
  const angle = Math.min(0.999, (percent ?? 0) / 100) * 2 * Math.PI;
  const x = 7 + 5.4 * Math.sin(angle);
  const y = 7 - 5.4 * Math.cos(angle);
  return (
    <span className={`ring${className ? ` ${className}` : ""}`} title={title ?? usageTitle(usage)}>
      {percent !== undefined && (
        <svg viewBox="0 0 14 14" aria-hidden="true">
          <circle cx="7" cy="7" r="5.4" fill="none" stroke="currentColor" strokeOpacity=".35" strokeWidth="1.6" />
          {percent > 0 && <path d={`M7 1.6A5.4 5.4 0 ${angle > Math.PI ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}`} fill="none" stroke="currentColor" strokeWidth="1.6" />}
        </svg>
      )}
      <span className="rt">{text}</span>
    </span>
  );
}
