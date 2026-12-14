import { useState } from 'react';

/**
 * Small player avatar that falls back to the name's initial when no head image is available.
 */

interface PlayerHeadProps {
  name: string;
  skin: string | null;
}

export function PlayerHead({ name, skin }: PlayerHeadProps) {
  const [failed, setFailed] = useState(false);

  if (!skin || failed) {
    return (
      <span className="flex h-4 w-4 shrink-0 items-center justify-center bg-slate-700 font-mono text-[9px] text-white">
        {name.slice(0, 1).toUpperCase()}
      </span>
    );
  }

  return (
    <img
      src={`/api/images/player/${encodeURIComponent(skin)}`}
      alt=""
      onError={() => setFailed(true)}
      className="h-4 w-4 shrink-0 bg-slate-800 [image-rendering:pixelated]"
    />
  );
}
