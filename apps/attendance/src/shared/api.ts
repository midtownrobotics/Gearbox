// SPDX-License-Identifier: AGPL-3.0-only
import { redirectToSignIn } from "@g3/ui";
export const API = import.meta.env.VITE_API_BASE_URL;

export type Me = {
  id: string;
  displayName: string;
  email: string;
  isAdmin: boolean;
  /** A box's display showing the QR codes: it may run the kiosk too. */
  isKioskDisplay?: boolean;
};

/** Off to the team's ID sign-in page, coming back here (the same for every app). */
export function redirectToLogin(): void {
  redirectToSignIn();
}
