import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Load these Node-only libraries from node_modules at runtime instead of
  // bundling them (unpdf, mammoth fs access and playwright's browser
  // launcher all break when bundled).
  serverExternalPackages: ["unpdf", "mammoth", "playwright"],
  // playwright-core loads its browser registry through a COMPUTED require —
  // require(path.join(packageRoot, "browsers.json")) — which Vercel's file
  // tracing cannot see. Without this the lambda ships without browsers.json
  // and every /api/run dies with "Cannot find module
  // '/var/task/node_modules/playwright-core/browsers.json'" before the
  // remote-browser connection is ever attempted.
  outputFileTracingIncludes: {
    "/api/run": [
      "./node_modules/playwright-core/browsers.json",
      "./node_modules/playwright/browsers.json",
    ],
  },
  // Hide the Next.js dev-tools bubble in the corner — the app shows its own
  // brand floating action button instead.
  devIndicators: false,
};

export default nextConfig;
