/**
 * Cartographic compass rose drawn flat on the ground plane and tilted to match the map's pitch.
 */

interface CompassRoseProps {
  deg: number;
  tiltDeg?: number;
  title?: string;
}

const ROSE_SIZE_PX = 192;
const ROSE_PERSPECTIVE_PX = 700;

const MINOR_TICKS = Array.from({ length: 24 }, (_, i) => i * 15).filter((a) => a % 45 !== 0);

export function CompassRose({ deg, tiltDeg = 0, title }: CompassRoseProps) {
  const tilted = tiltDeg > 0.5;
  const footprintPx = tilted ? ROSE_SIZE_PX * Math.cos((tiltDeg * Math.PI) / 180) : ROSE_SIZE_PX;

  return (
    <div
      title={title}
      aria-label={title ?? `Compass North ${deg} degrees`}
      className="pointer-events-none flex items-center select-none bg-transparent"
      style={tilted ? { perspective: `${ROSE_PERSPECTIVE_PX}px`, height: footprintPx } : undefined}
    >
      <svg
        viewBox="0 0 120 120"
        className="h-48 w-48 shrink-0 overflow-visible transition-transform duration-150"
        style={{
          transform: tilted
            ? `rotateX(${tiltDeg}deg) rotateZ(${deg}deg)`
            : `rotate(${deg}deg)`,
        }}
        aria-hidden="true"
      >
        <circle
          cx="60"
          cy="60"
          r="34"
          fill="none"
          stroke="#1e293b"
          strokeOpacity="0.55"
          strokeWidth="1"
        />
        <circle
          cx="60"
          cy="60"
          r="31.5"
          fill="none"
          stroke="#ffffff"
          strokeOpacity="0.6"
          strokeWidth="0.75"
        />
        <circle
          cx="60"
          cy="60"
          r="15.5"
          fill="none"
          stroke="#1e293b"
          strokeOpacity="0.4"
          strokeWidth="0.8"
        />
        {MINOR_TICKS.map((angle) => (
          <line
            key={angle}
            x1="60"
            y1="26"
            x2="60"
            y2={angle % 30 === 0 ? '28.8' : '27.6'}
            stroke="#1e293b"
            strokeOpacity="0.55"
            strokeWidth={angle % 30 === 0 ? '1' : '0.7'}
            transform={`rotate(${angle} 60 60)`}
          />
        ))}

        <g stroke="#0f172a" strokeWidth="0.8" strokeLinejoin="round">
          <polygon points="60,60 81.21,38.79 60,52" fill="#f8fafc" />
          <polygon points="60,60 81.21,38.79 68,60" fill="#64748b" />
          <polygon points="60,60 81.21,81.21 68,60" fill="#f8fafc" />
          <polygon points="60,60 81.21,81.21 60,68" fill="#64748b" />
          <polygon points="60,60 38.79,81.21 60,68" fill="#f8fafc" />
          <polygon points="60,60 38.79,81.21 52,60" fill="#64748b" />
          <polygon points="60,60 38.79,38.79 52,60" fill="#f8fafc" />
          <polygon points="60,60 38.79,38.79 60,52" fill="#64748b" />
        </g>

        <g stroke="#0f172a" strokeWidth="0.9" strokeLinejoin="round">
          <polygon points="60,60 60,21 53.28,53.28" fill="#ef4444" />
          <polygon points="60,60 60,21 66.72,53.28" fill="#991b1b" />
          <polygon points="60,60 99,60 66.72,53.28" fill="#f8fafc" />
          <polygon points="60,60 99,60 66.72,66.72" fill="#334155" />
          <polygon points="60,60 60,99 66.72,66.72" fill="#f8fafc" />
          <polygon points="60,60 60,99 53.28,66.72" fill="#334155" />
          <polygon points="60,60 21,60 53.28,66.72" fill="#f8fafc" />
          <polygon points="60,60 21,60 53.28,53.28" fill="#334155" />
        </g>

        <circle cx="60" cy="60" r="3.4" fill="#f8fafc" stroke="#0f172a" strokeWidth="1.1" />
        <circle cx="60" cy="60" r="1.2" fill="#0f172a" />

        <g
          fontFamily="ui-serif, Georgia, Cambria, serif"
          fontSize="7.5"
          fontWeight="600"
          fill="#1e293b"
          stroke="#ffffff"
          strokeWidth="2.2"
          paintOrder="stroke"
          strokeLinejoin="round"
          textAnchor="middle"
          dominantBaseline="central"
        >
          <text x="88" y="32">NE</text>
          <text x="88" y="88">SE</text>
          <text x="32" y="88">SW</text>
          <text x="32" y="32">NW</text>
        </g>

        <g
          fontFamily="ui-serif, Georgia, Cambria, serif"
          fontSize="12"
          fontWeight="700"
          stroke="#ffffff"
          strokeWidth="2.8"
          paintOrder="stroke"
          strokeLinejoin="round"
          textAnchor="middle"
          dominantBaseline="central"
        >
          <text x="60" y="11" fill="#b91c1c">N</text>
          <text x="109" y="60" fill="#0f172a">E</text>
          <text x="60" y="109" fill="#0f172a">S</text>
          <text x="11" y="60" fill="#0f172a">W</text>
        </g>
      </svg>
    </div>
  );
}
