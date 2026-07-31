/**
 * Opens a Google OAuth URL via the local desktop server, which prefers Chrome
 * over the system default browser. Falls back to window.open if the local
 * endpoint is unavailable (e.g. running outside the desktop shell).
 */
export async function openAuthUrlInBrowser(authUrl: string): Promise<void> {
  try {
    const response = await fetch('/api/local/open-browser', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: authUrl }),
    });
    if (response.ok) return;
  } catch {
    // Fall through to the default browser below.
  }
  window.open(authUrl, '_blank', 'noopener,noreferrer');
}
