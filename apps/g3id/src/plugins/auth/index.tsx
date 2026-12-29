// SPDX-License-Identifier: AGPL-3.0-only
import { Moved } from "../../shared/moved";
import type { Plugin } from "../../shared/plugin-types";
import { CheckPage } from "./check-page";
import { DemoPage } from "./demo-page";
import { DisplayPage } from "./display-page";
import { EmailLoginPage } from "./email-login-page";
import { ForgotPage } from "./forgot-page";
import { LoginPage } from "./login-page";
import { NamePage } from "./name-page";
import { OAuthErrorPage } from "./oauth-error-page";
import { PendingPage } from "./pending-page";
import { SignInLinkPage } from "./sign-in-link-page";
import { SignupEmailPage } from "./signup-email-page";
import { SignupPage } from "./signup-page";
import { SlackLoginPage } from "./slack-login-page";

export const authPlugin: Plugin = {
  name: "auth",
  routes: [
    { path: "/login", element: <LoginPage /> },
    { path: "/demo", element: <DemoPage /> },
    // A box's display that can't show its screen: why.
    { path: "/display", element: <DisplayPage /> },
    { path: "/login/email", element: <EmailLoginPage /> },
    { path: "/login/forgot", element: <ForgotPage /> },
    { path: "/login/error", element: <OAuthErrorPage /> },
    { path: "/login/slack", element: <SlackLoginPage /> },
    { path: "/sign-in-link", element: <SignInLinkPage /> },
    { path: "/signup", element: <SignupPage /> },
    { path: "/signup/check", element: <CheckPage /> },
    { path: "/signup/email", element: <SignupEmailPage /> },
    { path: "/signup/name", element: <NamePage /> },
    { path: "/signup/pending", element: <PendingPage /> },
    // ID only signs people in: the account page is on the team's home now.
    { path: "/dashboard", element: <Moved app="portal" to="/account" /> },
    // Moved to Attendance.
    { path: "/leaderboard", element: <Moved app="attendance" to="/leaderboard" /> },
    { path: "/", element: <Moved app="portal" to="/" /> },
  ],
  navItems: [
    { label: "Sign in", to: "/login", order: 2, audience: "signed-out" },
    { label: "Sign up", to: "/signup", order: 3, audience: "signed-out" },
  ],
};
