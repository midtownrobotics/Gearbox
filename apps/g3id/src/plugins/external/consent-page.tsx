// SPDX-License-Identifier: AGPL-3.0-only
import { appUrl } from "@g3/site-config";
import { Button, ErrorBanner, Spinner, buttonClass } from "@g3/ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

// Opening one of the team's external apps (docs/roadmap/connections.md, "Sign-in through the
// gateway"): the gateway sends a member without a session for the app here, on the team's own
// address, where their session is (`?app=<slug>&to=<path>`). The first time, and again once the app
// is given more, they see what it will get and say yes or no; otherwise it goes straight back.

const apiBase = import.meta.env.VITE_API_BASE_URL ?? "";

type AskedFor = { app: string; team: string; items: string[]; consented: boolean };
type Problem = { error: string };

/** Asks ID what the app gets (GET) or answers (POST); null: signed out. */
async function consent(
  app: string,
  to: string,
  approve?: boolean,
): Promise<AskedFor | { to: string } | null> {
  const res =
    approve === undefined
      ? await fetch(`${apiBase}/external/consent?${new URLSearchParams({ app, to })}`, {
          credentials: "include",
        })
      : await fetch(`${apiBase}/external/consent`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ app, to, approve }),
        });
  if (res.status === 401) return null;
  const body = (await res.json().catch(() => ({}))) as AskedFor | { to: string } | Problem;
  if (!res.ok || "error" in body) throw body as Problem;
  return body;
}

export function ConsentPage() {
  const { search } = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  const app = params.get("app") ?? "";
  const to = params.get("to") ?? "/";
  // Another page could show this one in a frame and get a click on Allow: never answer there.
  const framed = window.self !== window.top;
  const [request, setRequest] = useState<AskedFor | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);

  // One answer per visit: each makes a code, used once. React runs the page's first check twice in
  // development.
  const answered = useRef(false);
  const answer = useCallback(
    async (approve: boolean) => {
      if (answered.current) return;
      answered.current = true;
      setBusy(true);
      try {
        const done = await consent(app, to, approve);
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
    [app, to, navigate],
  );

  useEffect(() => {
    if (framed) return;
    consent(app, to)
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
  }, [framed, app, to, navigate, answer]);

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
      <Frame title="Can't open this app">
        <ErrorBanner message={problem.error} />
        <a href={appUrl("portal")} className={`${buttonClass("secondary")} w-full`}>
          Back to your team's home
        </a>
      </Frame>
    );
  }
  // Checking, or already agreed and on the way back to the app.
  if (!request) return <Spinner label="Opening the app…" />;

  return (
    <Frame title={`Open ${request.app}?`}>
      <p className="text-sm text-secondary-600">
        {request.app} is an app {request.team} made and runs itself. Gearbox doesn't check it. It
        will get:
      </p>
      <ul className="list-disc space-y-1 pl-5 text-left text-sm text-secondary-800">
        {request.items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p className="text-sm text-secondary-600">Never enter your Gearbox password on its pages.</p>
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
