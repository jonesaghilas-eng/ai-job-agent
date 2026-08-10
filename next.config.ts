import type { NextConfig } from "next";

// Next.js 15+ worker threads can race when generating manifests in standalone
// output, producing intermittent ENOENT on pages-manifest.json. Disable them.
process.env.NEXT_PRIVATE_WORKER_THREADS = 'false';

const isLocalDesktopBuild = process.env.NEXUS_LOCAL_MODE === 'true';

const nextConfig: NextConfig = {
  // Standalone output bundles the minimal server + node_modules so the app
  // can run without the full repo. The SwiftUI shell copies .next-local/standalone
  // into the app bundle; no npm install needed at runtime.
  output: isLocalDesktopBuild ? 'standalone' : undefined,
  // Keep the desktop bundle separate from ordinary development/production
  // builds. The local UI needs desktop flags compiled into client chunks;
  // sharing `.next` let a later normal build silently replace them.
  distDir: isLocalDesktopBuild ? '.next-local' : '.next',
  // Runtime state is never an application dependency. Explicit exclusions
  // keep Next's conservative file tracer from copying a live browser profile,
  // database, uploaded document, or log into a standalone desktop artifact.
  outputFileTracingExcludes: {
    '/*': [
      './worker/nexus-profile/**/*',
      './.nexus-data/**/*',
      './.nexus-local/**/*',
      './worker/.nexus-data/**/*',
      './bin/python-libs/**/*',
      './mac-app/bin/python-libs/**/*',
      './playwright-browsers/**/*',
      './worker/playwright-browsers/**/*',
      './skyvern-wheelhouse/**/*',
      './worker/skyvern-wheelhouse/**/*',
      // Build/config files and source trees that are compiled into server
      // chunks. release-identity.ts reads runtime files from process.cwd()
      // (the repo/runtime root) so the source tree should not be duplicated
      // into the standalone output.
      './next.config.ts',
      './AGENTS.md',
      './CLAUDE.md',
      './CHANGELOG.md',
      './AUDIT-REPORT.md',
      './PHASE*.md',
      './README.md',
      './eslint.config.mjs',
      './components.json',
      './app/**/*.{ts,tsx}',
      './components/**/*.{ts,tsx}',
      './docs/**/*',
      './lib/**/*.{ts,tsx}',
      './generated/**/*.{ts,tsx}',
      './mac-app/**/*',
      './mac-hub/**/*',
      './nexus-connector/**/*',
      './design-system/**/*.{ts,tsx}',
      './prisma/schema.*.prisma',
      './prisma/local-migrations/**/*',
      './prisma/sqlite-migrations/**/*',
      './worker/src/**/*',
      './worker/package.json',
      './worker/package-lock.json',
      './worker/tsconfig.json',
      './worker/test-form-advance.mjs',
      './worker/RUN-ON-MAC.md',
      './worker/README.md',
      './bin/uv',
      './bin/python-libs/**/*',
    ],
  },
  // Pin the project root with the module path instead of __dirname/process.cwd()
  // so the workspace root is deterministic and does not trigger whole-project
  // tracing. import.meta.dirname resolves to the directory containing this file.
  turbopack: {
    root: import.meta.dirname,
  },
  // Turbopack leaves process.env lookups in client chunks unless these desktop
  // flags are declared explicitly. Without this, the local UI attempts to
  // initialize auth and crashes before rendering its first screen.
  env: {
    NEXT_PUBLIC_NEXUS_LOCAL_MODE: process.env.NEXT_PUBLIC_NEXUS_LOCAL_MODE ?? 'false',
  },
};

export default nextConfig;
