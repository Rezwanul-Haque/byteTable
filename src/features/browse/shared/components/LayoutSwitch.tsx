// List, Columns, Map: how the open folder is laid out. Icons only; the name is
// read out and the tooltip says what each one shows.

import { Icon } from "../../../../shared/ui/Icon";
import "./LayoutSwitch.css";

export function LayoutSwitch<V extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: V;
  options: { value: V; label: string; icon: string; title: string }[];
  onChange: (value: V) => void;
}) {
  return (
    <div className="set-seg lay-switch" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={"set-seg-btn" + (value === o.value ? " active" : "")}
          aria-pressed={value === o.value}
          aria-label={o.label}
          title={o.title}
          onClick={() => value !== o.value && onChange(o.value)}
        >
          <Icon name={o.icon} size={15} />
        </button>
      ))}
    </div>
  );
}
