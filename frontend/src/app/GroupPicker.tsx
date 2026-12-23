"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";

interface Group {
  id: string;
  name: string;
}

interface Props {
  groups: Group[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}

// Searchable combobox for WhatsApp groups. Type to filter, arrows to move,
// Enter to pick, Escape to close.
export default function GroupPicker({ groups, value, onChange, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();

  const selected = groups.find((g) => g.id === value);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? groups.filter((g) => g.name.toLowerCase().includes(q)) : groups;
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [groups, query]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const openList = () => {
    if (disabled) return;
    setQuery("");
    setActive(Math.max(0, filtered.findIndex((g) => g.id === value)));
    setOpen(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const pick = (g: Group) => {
    onChange(g.id);
    setOpen(false);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (filtered[active]) pick(filtered[active]);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className="relative">
      {!open ? (
        <button
          type="button"
          onClick={openList}
          disabled={disabled}
          aria-haspopup="listbox"
          className="w-full flex items-center justify-between gap-2 bg-[#09090b] border border-white/5 rounded-xl px-4 py-2.5 text-sm text-left transition-[border-color] duration-150 hover:border-white/15 focus:outline-none focus:border-green-500/50 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <span className={`truncate ${selected ? "text-zinc-200" : "text-zinc-500"}`}>
            {selected?.name ?? (groups.length ? "Select a group" : "Loading groups...")}
          </span>
          <ChevronDown className="w-4 h-4 text-zinc-500 shrink-0" />
        </button>
      ) : (
        <div className="flex items-center gap-2 bg-[#09090b] border border-green-500/50 rounded-xl px-4 py-2.5">
          <Search className="w-4 h-4 text-zinc-500 shrink-0" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={filtered[active] ? `${listId}-${active}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
            placeholder={`Search ${groups.length} groups`}
            className="flex-1 min-w-0 bg-transparent text-sm text-zinc-200 placeholder:text-zinc-600 focus:outline-none"
          />
        </div>
      )}

      {open && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          className="absolute z-20 mt-1.5 w-full max-h-72 overflow-y-auto overscroll-contain rounded-xl bg-[#18181b] border border-white/10 shadow-[0_8px_24px_rgba(0,0,0,0.5)] py-1 custom-scrollbar"
        >
          {filtered.length === 0 ? (
            <li className="px-4 py-3 text-sm text-zinc-500">No groups match “{query}”</li>
          ) : (
            filtered.map((g, i) => (
              <li
                key={g.id}
                id={`${listId}-${i}`}
                data-index={i}
                role="option"
                aria-selected={g.id === value}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(g);
                }}
                className={`mx-1 px-3 py-2 rounded-lg text-sm flex items-center justify-between gap-2 cursor-pointer ${i === active ? "bg-white/[0.06] text-white" : "text-zinc-300"}`}
              >
                <span className="truncate">{g.name}</span>
                {g.id === value && <Check className="w-4 h-4 text-green-400 shrink-0" />}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
