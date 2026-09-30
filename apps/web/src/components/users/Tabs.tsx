import { useRef, type KeyboardEvent } from "react";

import { Icon, type IconName } from "../Icon";

export interface TabItem<K extends string> {
  id: K;
  label: string;
  icon?: IconName;
}

interface TabsProps<K extends string> {
  items: TabItem<K>[];
  active: K;
  onChange: (id: K) => void;
  label: string;
  idPrefix: string;
}

/** WAI-ARIA tabs: arrow keys, Home/End; panels use `${idPrefix}-panel-${id}`. */
export function Tabs<K extends string>({ items, active, onChange, label, idPrefix }: TabsProps<K>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % items.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault();
    onChange(items[next].id);
    refs.current[next]?.focus();
  };
  return (
    <div className="ap-tabs" role="tablist" aria-label={label}>
      {items.map((item, index) => (
        <button
          key={item.id}
          ref={(element) => {
            refs.current[index] = element;
          }}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${item.id}`}
          aria-selected={item.id === active}
          aria-controls={`${idPrefix}-panel-${item.id}`}
          tabIndex={item.id === active ? 0 : -1}
          className={item.id === active ? "active" : undefined}
          onClick={() => onChange(item.id)}
          onKeyDown={(event) => move(event, index)}
        >
          {item.icon && <Icon name={item.icon} size={18} />}
          {item.label}
        </button>
      ))}
    </div>
  );
}
