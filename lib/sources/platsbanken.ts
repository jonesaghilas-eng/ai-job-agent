import { scrapePlatsbankenJobs } from '../scraper';
import type { JobSource, RawJob } from './types';

/** Arbetsförmedlingen / Platsbanken (JobTech JobSearch) — official, no auth, Sweden. */
export const platsbankenSource: JobSource = {
  id: 'platsbanken',
  isEnabled: () => true,
  async fetch(query, limit, offset = 0) {
    const jobs = await scrapePlatsbankenJobs(query, limit, offset);
    return jobs.map((j): RawJob => ({ ...j, source: 'platsbanken' }));
  },
};
