/**
 * Team switcher — a native <select> styled to feel like a team picker.
 *
 * We started with a Radix Select but it fought the popup environment (the
 * portal + blur handling closed it ~200ms after opening). A native select
 * always opens. Here it renders as a tappable pill (team name + chevron) so
 * it reads as a real control rather than a bare dropdown.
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
