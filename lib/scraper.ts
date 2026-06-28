/** Subset of the JobTech/Platsbanken API hit shape we rely on. */
interface PlatsbankenHit {
  headline?: string;
  occupation?: { label?: string };
  employer?: { name?: string };
  description?: { text?: string };
  webpage_url?: string;
  id?: string;
  workplace_address?: { municipality?: string; city?: string };
  application_details?: { email?: string | null; url?: string | null };
}

export type ApplyMethod = 'EMAIL' | 'FORM' | 'EXTERNAL';

export interface ScrapedJob {
  title: string;
  company: string;
  description: string;
  url: string;
  location: string | null;
  /** How to apply, derived from the ad's application details. */
  applyMethod: ApplyMethod;
  /** Email address (EMAIL) or application URL (FORM/EXTERNAL). */
  applyTarget: string | null;
}

/** Classify how a posting is applied to, from its application_details. */
function classifyApply(
  details: PlatsbankenHit['application_details'],
  fallbackUrl: string,
): { applyMethod: ApplyMethod; applyTarget: string | null } {
  const email = details?.email?.trim();
  if (email) return { applyMethod: 'EMAIL', applyTarget: email };

  const url = details?.url?.trim();
  if (url) return { applyMethod: 'FORM', applyTarget: url };

  return { applyMethod: 'EXTERNAL', applyTarget: fallbackUrl };
}

/**
 * Scrapes job listings from Arbetsförmedlingen (Platsbanken) JobTech API.
 * This is a public API provided by the Swedish Public Employment Service.
 */
export async function scrapePlatsbankenJobs(query: string = "", limit: number = 10, offset: number = 0): Promise<ScrapedJob[]> {
  try {
    // offset pages through results so repeated runs find NEW postings (max offset 2000 per JobTech).
    const off = Math.max(0, Math.min(2000, offset));
    const response = await fetch(`https://jobsearch.api.jobtechdev.se/search?q=${encodeURIComponent(query)}&limit=${limit}&offset=${off}`, {
      headers: {
        'Accept': 'application/json',
      }
    });

    if (!response.ok) {
      console.error("Failed to fetch jobs from Platsbanken", response.statusText);
      return [];
    }

    const data: { hits?: PlatsbankenHit[] } = await response.json();
    const hits = data.hits ?? [];

    return hits.map((hit) => {
      const url = hit.webpage_url || `https://arbetsformedlingen.se/platsbanken/annonser/${hit.id}`;
      return {
        title: hit.headline || hit.occupation?.label || "Unknown Title",
        company: hit.employer?.name || "Unknown Company",
        description: hit.description?.text || "No description provided.",
        url,
        location: hit.workplace_address?.municipality || hit.workplace_address?.city || null,
        ...classifyApply(hit.application_details, url),
      };
    });
  } catch (error) {
    console.error("Error scraping Platsbanken:", error);
    return [];
  }
}
