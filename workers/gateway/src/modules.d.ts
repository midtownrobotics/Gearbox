// SPDX-License-Identifier: AGPL-3.0-only
// Files the gateway serves as they are (wrangler.toml's [[rules]]).
declare module "*.client.js" {
  const text: string;
  export default text;
}
declare module "*.ttf" {
  const data: ArrayBuffer;
  export default data;
}
