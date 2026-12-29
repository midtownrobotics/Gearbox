// SPDX-License-Identifier: AGPL-3.0-only
import { Button, ErrorBanner, Loading } from "@g3/ui";
import { useEffect, useState } from "react";
import { api } from "../../lib/api";

// A one-time sign-in link an admin or a Gearbox operator made (the worker's lib/sign-in-links.ts).
// The token is the address's fragment, which never reaches a server; opening the page only says
// whose account it is, so a chat's link preview doesn't use it up. Sign in spends it.

export function SignInLinkPage() {
  const [token] = useState(() => window.location.hash.slice(1));
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the page opens
  useEffect(() => {
    // Out of the address, so it isn't left in the browser's history.
    window.history.replaceState(null, "", window.location.pathname);
    api.auth["sign-in-link"].check
      .$post({ json: { token } })
      .then(async (res) => {
        const body = (await res.json()) as { displayName?: string; error?: string };
        if (!res.ok || !body.displayName) throw new Error(body.error);
        setName(body.displayName);
      })
      .catch((err: Error) =>
        setError(err.message || "This sign-in link has expired or was already used."),
      );
  }, []);

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.auth["sign-in-link"].$post({ json: { token } });
      const body = (await res.json()) as { to?: string; error?: string };
      if (!res.ok || !body.to) throw new Error(body.error ?? "Couldn't sign you in.");
      window.location.href = body.to;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't sign you in.");
      setBusy(false);
    }
  }

  return (
    <main className="flex-1 flex items-center justify-center px-4 py-10 bg-page">
      <div className="w-full max-w-md space-y-6 text-center">
        <h1 className="text-3xl text-secondary-900">Sign-in link</h1>
        {error && <ErrorBanner message={error} />}
        {!error && name === null && <Loading />}
        {!error && name !== null && (
          <>
            <p className="text-sm text-secondary-600">
              This link signs you in once as <strong className="text-secondary-900">{name}</strong>.
              Then link a way to sign in for next time on your Account page.
            </p>
            <Button size="lg" onClick={() => void signIn()} disabled={busy}>
              Sign in as {name}
            </Button>
          </>
        )}
      </div>
    </main>
  );
}
