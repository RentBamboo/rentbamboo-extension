/**
 * A shadcn-style Select built on @radix-ui/react-select, styled to the
 * Editorial design tokens. The native <select> truncated long team names and
 * rendered the OS dropdown; this gives a proper styled menu with keyboard
 * navigation and a checkmark, matching the extension's look.
 */
import * as Select from "@radix-ui/react-select";

export function TeamSelect({
  value,
  onValueChange,
  placeholder,
  options,
}: {
  value: string;
  onValueChange: (v: string) => void;
  placeholder?: string;
  options: { value: string; label: string; logo?: string | null }[];
}) {
  return (
    <Select.Root value={value} onValueChange={onValueChange}>
      <Select.Trigger className="rb-select-trigger" aria-label="Switch team">
        <Select.Value placeholder={placeholder}>
          {options.find((o) => o.value === value)?.label ?? placeholder ?? ""}
        </Select.Value>
        <Select.Icon className="rb-select-chevron" aria-hidden>
          ▾
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          className="rb-select-content"
          position="item-aligned"
          sideOffset={6}
          align="end"
        >
          <Select.Viewport className="rb-select-viewport">
            {options.map((opt) => (
              <Select.Item key={opt.value} value={opt.value} className="rb-select-item">
                <span className="rb-select-logo">
                  {opt.logo ? (
                    <img src={opt.logo} alt="" />
                  ) : (
                    <span className="rb-select-initial">{(opt.label || "?").charAt(0).toUpperCase()}</span>
                  )}
                </span>
                <Select.ItemText className="rb-select-label">{opt.label}</Select.ItemText>
                <Select.ItemIndicator className="rb-select-check" aria-hidden>
                  ✓
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
