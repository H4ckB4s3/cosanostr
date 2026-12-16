import React, { useEffect, useState } from 'react';

export interface BrandIconProps {
  name: string;
  className?: string;
  size?: number;
}

// Key aliases mapped to /img/<name>.png; every other key also probes /img/<key>.png directly
const PNG_ALIAS_MAP: Record<string, string> = {
  twitter: 'x',
  url: 'link',
};

// Monochrome black PNGs in /img/ -> invert in dark mode so they render crisp white
const BLACK_MONO_PNGS = new Set([
  'dcall',
  'ig',
  'nostr',
  'onion',
  'qr',
  'sn',
  'tempo',
]);

// Full-color PNGs in /img/ -> preserve original colors in both light & dark modes
const COLORED_PNGS = new Set([
  'pepe',
  'usdt',
  'namebase',
  'shakestation',
  'fav',
]);

function getPngThemeClass(mappedName: string): string {
  if (COLORED_PNGS.has(mappedName)) return '';
  if (BLACK_MONO_PNGS.has(mappedName)) return 'dark:invert';
  // White monochrome PNGs (x, link, btc, hns, ln, eth, gh, tg, etc.): keep pure white in dark mode, invert in light mode
  return 'invert dark:invert-0';
}

// Inline theme-aware SVG fallbacks (inherits currentColor -> crisp white in dark mode, dark in light mode)
const INLINE_SVG_PATHS: Record<string, string> = {
  xmr: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-6 14v-6l6 5.5L18 10v6h2.2a8.2 8.2 0 0 1-16.4 0H6z',
  zec: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 4.5V8h3v1.8L10.3 15.5H16V17h-3v1.5h-2V17H8v-1.8L13.7 9.5H8V8h3V6.5h2z',
  url: 'M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z',
};

export const BrandIcon: React.FC<BrandIconProps> = ({
  name,
  className = '',
  size = 18,
}) => {
  const key = name.toLowerCase();
  const mappedPng = PNG_ALIAS_MAP[key] || key;
  const [stage, setStage] = useState<'png' | 'svg' | 'monogram'>('png');

  useEffect(() => {
    setStage('png');
  }, [key]);

  if (stage === 'png') {
    const themeClass = getPngThemeClass(mappedPng);
    return (
      <img
        src={`/img/${mappedPng}.png`}
        alt={key}
        width={size}
        height={size}
        style={{ width: size, height: size }}
        className={`object-contain rounded-sm select-none ${themeClass} ${className}`}
        onError={() => {
          setStage(INLINE_SVG_PATHS[key] ? 'svg' : 'monogram');
        }}
      />
    );
  }

  if (stage === 'svg' && INLINE_SVG_PATHS[key]) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        className={`select-none ${className}`}
        aria-label={key}
      >
        <path d={INLINE_SVG_PATHS[key]} />
      </svg>
    );
  }

  const code = key.slice(0, 3).toUpperCase();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9.5" stroke="currentColor" strokeWidth="1.75" />
      <text
        x="12"
        y="15"
        textAnchor="middle"
        fill="currentColor"
        fontSize="7.5"
        fontWeight="700"
        fontFamily="monospace"
      >
        {code}
      </text>
    </svg>
  );
};
