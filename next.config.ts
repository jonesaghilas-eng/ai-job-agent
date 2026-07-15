import type { NextConfig } from "next";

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
  turbopack: {
    root: __dirname,
  },
  // Turbopack leaves process.env lookups in client chunks unless these desktop
  // flags are declared explicitly. Without this, the local UI attempts to
  // initialize auth and crashes before rendering its first screen.
  env: {
    NEXT_PUBLIC_NEXUS_LOCAL_MODE: process.env.NEXT_PUBLIC_NEXUS_LOCAL_MODE ?? 'false',
    NEXT_PUBLIC_NEXUS_LOCAL_USER_EMAIL: process.env.NEXT_PUBLIC_NEXUS_LOCAL_USER_EMAIL ?? '',
    NEXT_PUBLIC_NEXUS_LOCAL_USER_NAME: process.env.NEXT_PUBLIC_NEXUS_LOCAL_USER_NAME ?? '',
  },
};

export default nextConfig;
