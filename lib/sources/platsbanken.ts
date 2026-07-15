import { scrapePlatsbankenJobs } from '../scraper';
import {
  numericSourceCursor,
  sourceFetchFailure,
  sourceFetchSuccess,
  type JobSource,
  type RawJob,
} from './types';

/** Arbetsförmedlingen / Platsbanken (JobTech JobSearch) — official, no auth, Sweden. */
export const platsbankenSource: JobSource = {
  id: 'platsbanken',
  isEnabled: () => true,
  async fetch(request) {
    const offset = numericSourceCursor(request.cursor);
    try {
      const jobs = await scrapePlatsbankenJobs(request.query, request.limit, offset);
      const items = jobs.map((job): RawJob => ({ ...job, source: 'platsbanken' }));
      const nextOffset = Math.min(2_000, offset + request.limit);
      return sourceFetchSuccess(items, String(nextOffset), items.length < request.limit || nextOffset >= 2_000);
    } catch (error) {
      return sourceFetchFailure(request.cursor, error);
    }
  },
};
