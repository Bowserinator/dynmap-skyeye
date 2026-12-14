import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * Collapsible floating overlay panel that expands on hover and pins open on click.
 */

interface PinnablePanelProps {
  icon: ReactNode;
  label: string;
  className?: string;
  children: ReactNode;
}

export function PinnablePanel({ icon, label, className = '', children }: PinnablePanelProps) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = hovered || pinned;

  return (
    <div
      className={`pointer-events-auto flex min-h-0 flex-col border border-slate-300 border-b-2 border-b-slate-400 bg-white ${className}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onClick={() => setPinned((p) => !p)}
        aria-expanded={open}
        title={pinned ? 'Click to unlock' : 'Click to keep open'}
        className="flex w-full shrink-0 items-center gap-2 px-2.5 py-1.5 text-[13px] font-semibold text-slate-900 transition-colors hover:bg-slate-100 active:bg-slate-200 whitespace-nowrap"
      >
        {icon}
        <span>{label}</span>
        <ChevronDown
          className={`ml-auto h-3.5 w-3.5 transition-transform ${open ? '' : '-rotate-90'} ${
            pinned ? 'text-slate-900' : 'text-slate-400'
          }`}
          aria-hidden="true"
        />
      </button>

      {open && <div className="flex min-h-0 flex-col border-t border-slate-200">{children}</div>}
    </div>
  );
}
