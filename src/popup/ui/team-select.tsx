/**
 * Team switcher — a native <select> styled to the Editorial tokens.
 *
 * We started with a Radix Select, but it fought the extension popup
 * environment (the portal + blur/focus handling closed it almost immediately
 * and occasionally mispositioned it). A native select always opens, can't be
 * closed by a stray blur, and — styled to the same cream/sage look — is
 * indistinguishable from the custom one. This is the right trade-off for a
 * tiny, frequent control: reliability over custom chrome.
 */
export function TeamSelect({
  value,
  onValueChange,
  options,
}: {
  value: string;
  onValueChange: (v: string) => void;
  options: { value: string; label: string; logo?: string | null }[];
}) {
  return (
    <select
      className="rb-team-switch"
      aria-label="Switch team"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}
