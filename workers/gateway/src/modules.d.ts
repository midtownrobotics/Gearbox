// SPDX-License-Identifier: AGPL-3.0-only
// The team bar's build (packages/team-bar's dist, built by the gateway's scripts).
declare module "@g3/team-bar/bar" {
  /** The bar's script. */
  const script: string;
  export default script;
}
declare module "@g3/team-bar/font" {
  /** Agency FB, as base64. */
  const font: string;
  export default font;
}
