/* Small inline icons (stroke = currentColor). */
const base = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export const IconSound = ({ on }: { on: boolean }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...base}>
    <path d="M11 5 6 9H3v6h3l5 4z" />
    {on ? <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" /> : <path d="m16 9 5 6M21 9l-5 6" />}
  </svg>
);
export const IconBell = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...base}>
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0" />
  </svg>
);
export const IconPlay = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...base}>
    <path d="M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7" />
  </svg>
);
export const IconCheck = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...base}><path d="m5 12 5 5 9-10" /></svg>
);
export const IconX = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...base}><path d="M6 6l12 12M18 6 6 18" /></svg>
);
export const IconBack = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" {...base}><path d="M15 18l-6-6 6-6" /></svg>
);
export const Mark = () => (
  <svg className="brand__mark" viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="8" fill="var(--ink-2)" />
    <path d="M4 18h6l3-8 4 14 3-9 2 3h6" fill="none" stroke="var(--calm)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
