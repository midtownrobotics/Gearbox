// SPDX-License-Identifier: AGPL-3.0-only
import { Button, ErrorBanner, Spinner, buttonClass } from "@g3/ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

// Signing in to one of the team's external apps (docs/roadmap/connections.md, C.4): ID's
// /api/oidc/authorize sends the member here, on the team's own address, where their session is.
// The first time, they see what the app will get and say yes or no; after that it goes straight
// back to the app.

const apiBase = import.meta.env.VITE_API_BASE_URL ?? "";

type AskedFor = { app: string; team: string; items: string[]; consented: boolean };
type Problem = { error: string; back?: string };

/** Asks ID about the app's request (GET) or answers it (POST); null: signed out. */
async function consent(
  query: string,
  approve?: boolean,
): Promise<AskedFor | { to: string } | null> {
  const res =
    approve === undefined
      ? await fetch(`${apiBase}/oidc/consent?${query}`, { credentials: "include" })
      : await fetch(`${apiBase}/oidc/consent`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, approve }),
        });
  if (res.status === 401) return null;
  const body = (await res.json().catch(() => ({}))) as AskedFor | { to: string } | Problem;
  if (!res.ok || "error" in body) throw body as Problem;
  return body;
}

export function AuthorizePage() {
  const { search } = useLocation();
  const navigate = useNavigate();
  const query = search.replace(/^\?/, "");
  // Another page could show this one in a frame and get a click on Allow: never answer there.
  const framed = window.self !== window.top;
  const [request, setRequest] = useState<AskedFor | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);

  // One answer per visit: each makes a code, and the app takes only the first back (its state is
  // used up). React runs the page's first check twice in development.
  const answered = useRef(false);
  const answer = useCallback(
    async (approve: boolean) => {
      if (answered.current) return;
      answered.current = true;
      setBusy(true);
      try {
        const done = await consent(query, approve);
        if (!done) {
          navigate(`/login?redirect=${encodeURIComponent(window.location.href)}`, {
            replace: true,
          });
        } else if ("to" in done) window.location.replace(done.to);
      } catch (err) {
        setProblem(err as Problem);
        answered.current = false;
        setBusy(false);
      }
    },
    [query, navigate],
  );

  useEffect(() => {
    if (framed) return;
    consent(query)
      .then((found) => {
        if (!found) {
          navigate(`/login?redirect=${encodeURIComponent(window.location.href)}`, {
            replace: true,
          });
        } else if ("items" in found) {
          // Agreed before: straight back to the app.
          if (found.consented) void answer(true);
          else setRequest(found);
        }
      })
      .catch((err: Problem) => setProblem(err));
  }, [framed, query, navigate, answer]);

  if (framed) {
    return (
      <Frame title="Open this page in its own window">
        <p className="text-sm text-secondary-600">
          For your safety, signing in to an app doesn't work inside another page.
        </p>
      </Frame>
    );
  }
  if (problem) {
    return (
      <Frame title="Can't sign in to this app">
        <ErrorBanner message={problem.error} />
        {problem.back && (
          <a href={problem.back} className={`${buttonClass("secondary")} w-full`}>
            Back to the app
          </a>
        )}
      </Frame>
    );
  }
  // Checking, or already agreed and on the way back to the app.
  if (!request) return <Spinner label="Signing you in…" />;

  return (
    <Frame title={`Sign in to ${request.app}`}>
      <p className="text-sm text-secondary-600">
        {request.app} is an app {request.team} made and runs itself. Gearbox doesn't check it. It
        will get:
      </p>
      <ul className="list-disc space-y-1 pl-5 text-left text-sm text-secondary-800">
        {request.items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p className="text-sm text-secondary-600">
        Never enter your Gearbox password on the app's own pages.
      </p>
      <div className="flex flex-col gap-3">
        <Button className="w-full" disabled={busy} onClick={() => void answer(true)}>
          Allow
        </Button>
        <Button
          variant="secondary"
          className="w-full"
          disabled={busy}
          onClick={() => void answer(false)}
        >
          Don't allow
        </Button>
      </div>
    </Frame>
  );
}

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex flex-1 items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm min-w-0 space-y-5">
        <h1 className="text-center text-3xl text-secondary-900">{title}</h1>
        {children}
      </div>
    </main>
  );
}
