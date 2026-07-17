import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // React Compiler intentionally skips these third-party hooks; this is an
      // expected library boundary, not an application defect.
      "react-hooks/incompatible-library": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next-local/**",
    "mac-app/dist/**",
    "out/**",
    "build/**",
    "generated/**",
    ".nexus-local/**",
    ".nexus-recovery/**",
    "uploads/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
