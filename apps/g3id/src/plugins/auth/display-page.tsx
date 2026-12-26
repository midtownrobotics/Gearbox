// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";

// What a box's display shows when it can't show its screen (the worker's routes/auth/display.ts):
// why, in words people near it and the admin who comes to look can act on. It never offers a
// sign-in: nobody can sign in at a display. The box signs in again by itself (a new code from Edge,
// within 10 minutes) unless its admin is no longer one; then once an admin saves its screen again.

type Reason = "address" | "app_off" | "admin" | "ended";

const BOXES = "the box's page (Admin → Boxes)";

function message(reason: Reason, app: string | null, adminName: string | null): string {
  switch (reason) {
    case "admin":
      return `${adminName ?? "The admin who chose its screen"}${adminName ? ", who chose its screen," : ""} is no longer an admin of the team. An admin can choose its screen again on ${BOXES} to sign it in again.`;
    case "app_off":
      return `${app ?? "Its screen's app"} is switched off for the team. An admin can switch it on in Manage Apps, or choose another screen on ${BOXES}.`;
    case "address":
      return `Its sign-in link was already used or too old. The box gets a new one and signs in again by itself within a few minutes. If this stays, an admin can choose its screen again on ${BOXES}.`;
    default:
      return `Its sign-in ended (it lasts 30 days, and ends when its screen changes). The box signs in again by itself within 10 minutes. If this stays, an admin can choose its screen again on ${BOXES}.`;
  }
}

export function DisplayPage() {
  const [searchParams] = useSearchParams();
  const given = searchParams.get("reason") as Reason | null;
  const app = searchParams.get("app");
  // The reason and the admin's name, from this display's cookie, when the address doesn't say.
  const [state, setState] = useState<{ reason: Reason; adminName: string | null } | null>(null);
  useEffect(() => {
    api.auth.display.state
      .$get()
      .then((res) => (res.ok ? res.json() : null))
      .then((s) =>
        setState(s?.display && s.reason ? { reason: s.reason, adminName: s.adminName } : null),
      )
      .catch(() => {});
  }, []);

  const reason: Reason = given ?? state?.reason ?? "ended";
  const adminName = reason === "admin" ? (state?.adminName ?? null) : null;
  return (
    <main className="flex-1 flex items-center justify-center p-8">
      <div className="max-w-4xl space-y-6 text-center">
        <h1 className="text-5xl text-secondary-900">This display is signed out</h1>
        <p className="text-2xl leading-relaxed text-secondary-600">
          {message(reason, app, adminName)}
        </p>
      </div>
    </main>
  );
}
