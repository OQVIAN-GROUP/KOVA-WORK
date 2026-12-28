import type { FC } from 'react';

export const LanguageLogo: FC<{ code: string; label?: string; size?: number }> = ({
  code,
  label,
  size = 15,
}) => {
  const c = code.toUpperCase();
  const title = label ?? c;

  if (c === 'PY') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-label={title}
        style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
      >
        <title>{title}</title>
        <path
          d="M11.9 2C7.8 2 8.1 3.8 8.1 3.8v1.9h4v.6H6.5S4 6 4 10.1s2.2 3.9 2.2 3.9h1.3v-2s-.1-2.2 2.2-2.2h3.8s2.1 0 2.1-2.1V4.2S16 2 11.9 2zm-2.1 1.4a.75.75 0 1 1 0 1.5.75.75 0 0 1 0-1.5z"
          fill="#3776ab"
        />
        <path
          d="M12.1 22c4.1 0 3.8-1.8 3.8-1.8v-1.9h-4v-.6h5.6s2.5.3 2.5-3.8-2.2-3.9-2.2-3.9h-1.3v2s.1 2.2-2.2 2.2h-3.8s-2.1 0-2.1 2.1v3.5S8 22 12.1 22zm2.1-1.4a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5z"
          fill="#ffd43b"
        />
      </svg>
    );
  }

  if (c === 'JS') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-label={title}
        style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
      >
        <title>{title}</title>
        <rect x="2" y="2" width="20" height="20" rx="3" fill="#f7df1e" />
        <text x="12.5" y="17.5" textAnchor="middle" fill="#18181b" fontSize="10.5" fontWeight="800" fontFamily="system-ui, sans-serif">JS</text>
      </svg>
    );
  }

  if (c === 'TS') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-label={title}
        style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
      >
        <title>{title}</title>
        <rect x="2" y="2" width="20" height="20" rx="3" fill="#3178c6" />
        <text x="12.5" y="17.5" textAnchor="middle" fill="#ffffff" fontSize="10.5" fontWeight="800" fontFamily="system-ui, sans-serif">TS</text>
      </svg>
    );
  }

  if (c === 'PS1' || c === 'SH') {
    const bg = c === 'PS1' ? '#2563eb' : '#16a34a';
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-label={title}
        style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
      >
        <title>{title}</title>
        <rect x="2" y="3" width="20" height="18" rx="3.5" fill={bg} />
        <path d="M7.5 9l4 3-4 3" fill="none" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        <line x1="13" y1="15.5" x2="17" y2="15.5" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }

  if (c === 'GIT') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-label={title}
        style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
      >
        <title>{title}</title>
        <rect x="4" y="4" width="16" height="16" rx="3" transform="rotate(45 12 12)" fill="#f05032" />
        <circle cx="9.5" cy="9.5" r="1.6" fill="#fff" />
        <circle cx="14.5" cy="14.5" r="1.6" fill="#fff" />
        <circle cx="9.5" cy="14.5" r="1.6" fill="#fff" />
        <path d="M9.5 11.1v1.8M11 10.7l2.5 2.5" stroke="#fff" strokeWidth="1.4" />
      </svg>
    );
  }

  const palette: Record<string, [string, string, string]> = {
    RS: ['#dea584', '#18181b', 'R'],
    GO: ['#00add8', '#ffffff', 'GO'],
    CSS: ['#2563eb', '#ffffff', '#'],
    HTML: ['#e34c26', '#ffffff', '</>'],
    JSON: ['#52525b', '#fde047', '{}'],
    YML: ['#e11d48', '#ffffff', 'Y'],
    SQL: ['#d97706', '#ffffff', 'DB'],
    MD: ['#475569', '#ffffff', 'M'],
    TOML: ['#9c4221', '#ffffff', 'T'],
  };
  const [bg, fg, glyph] = palette[c] ?? ['#52525b', '#ffffff', c.slice(0, 2)];

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-label={title}
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' }}
    >
      <title>{title}</title>
      <rect x="2" y="2" width="20" height="20" rx="3.5" fill={bg} />
      <text
        x="12"
        y="16.2"
        textAnchor="middle"
        fill={fg}
        fontSize={glyph.length >= 3 ? '8' : glyph.length === 2 ? '9.5' : '12'}
        fontWeight="800"
        fontFamily="system-ui, sans-serif"
      >
        {glyph}
      </text>
    </svg>
  );
};
