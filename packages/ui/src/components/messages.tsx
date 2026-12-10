// SPDX-License-Identifier: AGPL-3.0-only
/** Something went wrong, or isn't allowed. Red whatever the team's color: it means a problem. */
export function ErrorBanner({ message }: { message: string }) {
  return (
    <p className="text-red-800 text-sm bg-red-50 border border-red-300 rounded-lg px-4 py-2.5">
      {message}
    </p>
  );
}

/** It worked: a save, an import, a change that has no other sign on the page. */
export function SuccessBanner({ message }: { message: string }) {
  return (
    <p
      role="status"
      className="text-emerald-800 text-sm bg-emerald-50 border border-emerald-300 rounded-lg px-4 py-2.5"
    >
      ✓ {message}
    </p>
  );
}

/** Part of a page that is still loading. */
export function Loading() {
  return <p className="text-secondary-400 text-sm">Loading…</p>;
}

/** A gear's outline, centered on 12,12 in a 24-unit box: 8 teeth around a hole. */
const GEAR = (() => {
  const teeth = 8;
  const outer = 11;
  const root = 8.2;
  const hole = 3.4;
  const point = (r: number, a: number) =>
    `${(12 + r * Math.cos(a)).toFixed(2)},${(12 + r * Math.sin(a)).toFixed(2)}`;
  const step = (2 * Math.PI) / teeth;
  const edge = [];
  for (let i = 0; i < teeth; i++) {
    const a = i * step;
    // Each tooth: up its side, across the top, down, then along the root to the next.
    edge.push(
      point(root, a - step * 0.3),
      point(outer, a - step * 0.18),
      point(outer, a + step * 0.18),
      point(root, a + step * 0.3),
    );
  }
  return `M${edge.join("L")}Z M${12 + hole},12 a${hole},${hole} 0 1,0 ${-2 * hole},0 a${hole},${hole} 0 1,0 ${2 * hole},0Z`;
})();

/**
 * A whole page that's waiting on something before it can show anything (ID's step between an app
 * and its sign-in): a turning gear in the middle of the page, in the team's color, and what it's
 * doing.
 */
export function Spinner({ label = "Loading…" }: { label?: string }) {
  return (
    <main
      role="status"
      className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-16"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        className="h-14 w-14 animate-spin text-primary-500 [animation-duration:2.5s] motion-reduce:animate-none"
      >
        <path d={GEAR} fill="currentColor" fillRule="evenodd" />
      </svg>
      <p className="text-lg text-secondary-600">{label}</p>
    </main>
  );
}
