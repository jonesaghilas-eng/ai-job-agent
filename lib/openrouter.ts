/**
 * OpenRouter-specific configuration and consent version.
 *
 * Centralized here so route handlers and AI task modules share the same
 * constants, and the Next.js route file never needs to export values that
 * would leak into its public type signature.
 */
export const OPENROUTER_KEYCHAIN_SERVICE = 'com.nexus.desktop.secret';
export const OPENROUTER_KEYCHAIN_ACCOUNT = 'OPENROUTER_API_KEY';
export const OPENROUTER_KEYCHAIN_REF = 'KEYCHAIN_REF:OPENROUTER_API_KEY';
export const OPENROUTER_CONSENT_VERSION = 'openrouter-redacted-v1';
