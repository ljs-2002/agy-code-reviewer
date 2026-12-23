import React from "react";

const P = (d: string) => <path d={d} />;

const ICONS = {
  plus: P("M12 5v14M5 12h14"),
  trash: (
    <>
      {P("M4 7h16M9 7V4.5h6V7M18 7l-.8 12.2a1 1 0 0 1-1 .8H7.8a1 1 0 0 1-1-.8L6 7")}
      {P("M10 11v5M14 11v5")}
    </>
  ),
  refresh: (
    <>
      {P("M20 11a8 8 0 0 0-14.3-4.9L4 8")}
      {P("M4 4v4h4")}
      {P("M4 13a8 8 0 0 0 14.3 4.9L20 16")}
      {P("M20 20v-4h-4")}
    </>
  ),
  check: P("M5 12.5l4.5 4.5L19 7.5"),
  x: P("M17 7 7 17M7 7l10 10"),
  chevronLeft: P("M14.5 6 8.5 12l6 6"),
  chevronRight: P("M9.5 6l6 6-6 6"),
  chevronDown: P("M6 9.5l6 6 6-6"),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      {P("M20 20l-4.2-4.2")}
    </>
  ),
  eye: (
    <>
      {P("M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z")}
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  eyeOff: (
    <>
      {P("M3.5 3.5l17 17")}
      {P("M10.3 10.3a2.6 2.6 0 0 0 3.4 3.4")}
      {P("M9.6 5.8A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.9 3.7")}
      {P("M6.4 6.9A15.6 15.6 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 4.6-1.3")}
    </>
  ),
  plug: (
    <>
      {P("M9 3v5M15 3v5")}
      {P("M6.5 8h11v3a5.5 5.5 0 0 1-11 0V8Z")}
      {P("M12 16.5V21")}
    </>
  ),
  bolt: P("M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z"),
  sparkle: (
    <>
      {P("M12 4l1.6 4.4L18 10l-4.4 1.6L12 16l-1.6-4.4L6 10l4.4-1.6L12 4Z")}
      {P("M18.5 15.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4Z")}
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      {P("M3.5 12h17")}
      {P("M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5S9.7 5.9 12 3.5Z")}
    </>
  ),
  layers: (
    <>
      {P("M12 4l8.5 4.5L12 13 3.5 8.5 12 4Z")}
      {P("M3.5 12.5 12 17l8.5-4.5")}
      {P("M3.5 16.5 12 21l8.5-4.5")}
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15" r="3.5" />
      {P("M10.5 12.5 19 4M15.5 7.5l2.5 2.5M13.5 9.5l2 2")}
    </>
  ),
  server: (
    <>
      <rect x="4" y="4.5" width="16" height="6.5" rx="1.8" />
      <rect x="4" y="13" width="16" height="6.5" rx="1.8" />
      {P("M7.5 7.75h.01M7.5 16.25h.01")}
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      {P("M12 7.5V12l3 2")}
    </>
  ),
  sliders: (
    <>
      {P("M4 7h9M17 7h3M4 17h3M11 17h9")}
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  file: (
    <>
      {P("M13.5 3.5H7a1.5 1.5 0 0 0-1.5 1.5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5l-5-5Z")}
      {P("M13.5 3.5v5h5")}
    </>
  ),
  alert: (
    <>
      {P("M10.3 4.6 3.2 17a2 2 0 0 0 1.7 3h14.2a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0Z")}
      {P("M12 9.5v4M12 16.8h.01")}
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      {P("M12 11v5M12 8h.01")}
    </>
  ),
  circleCheck: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      {P("M8.5 12.2l2.4 2.4 4.6-5")}
    </>
  ),
  circleX: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      {P("M9.5 9.5l5 5M14.5 9.5l-5 5")}
    </>
  ),
  circleDot: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      {P("M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3")}
    </>
  ),
  terminal: P("M5 7.5l4.5 4.5L5 16.5M12 17h7"),
  folder: P(
    "M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5v-10Z",
  ),
  commit: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      {P("M3.5 12h5.3M15.2 12h5.3")}
    </>
  ),
  list: P("M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01"),
  timer: (
    <>
      <circle cx="12" cy="13.5" r="7" />
      {P("M12 10v3.5l2 1.5M10 3.5h4")}
    </>
  ),
  arrowUpRight: P("M8 16 16 8M9.5 8H16v6.5"),
  arrowUp: P("M12 18V6M6.5 11.5 12 6l5.5 5.5"),
  arrowDown: P("M12 6v12M6.5 12.5 12 18l5.5-5.5"),
  shield: P("M12 3.5 5 6.5v5.3c0 4.6 3 8.1 7 9.7 4-1.6 7-5.1 7-9.7V6.5l-7-3Z"),
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size = 16,
  className,
  style,
}: {
  name: IconName;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <svg
      className={`icon${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={style}
    >
      {ICONS[name]}
    </svg>
  );
}

export function LogoMark({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.75" y="2.75" width="18.5" height="18.5" rx="5" />
      <path d="M9 8.5 5.75 12 9 15.5M15 8.5l3.25 3.5L15 15.5" />
      <path d="M11 15.5l1.2 1.2 1.8-3.2" opacity="0.55" />
    </svg>
  );
}
