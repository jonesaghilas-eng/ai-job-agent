/**
 * Local, deliberately conservative CV-to-onboarding extraction.
 *
 * These are review drafts, not CandidateFacts. They make onboarding practical
 * without allowing raw CV text to silently become application truth. A user
 * still confirms the extracted rows with the normal "Spara och fortsätt"
 * action before anything can reach form filling or documents.
 */

export type CvWorkProposal = {
  employer: string;
  role: string;
  years: string;
  description: string;
};

export type CvEducationProposal = {
  school: string;
  degree: string;
  graduation_year: string;
  level: string;
};

export type CvOnboardingProposal = {
  work: CvWorkProposal[];
  education: CvEducationProposal[];
  skills: string[];
  languages: Array<{ name: string; level: string }>;
};

const EMPTY: CvOnboardingProposal = { work: [], education: [], skills: [], languages: [] };

const WORK_HEADINGS = new Set([
  'arbetslivserfarenhet', 'arbetslivserfarenheter', 'arbets erfarenhet',
  'erfarenhet', 'yrkeserfarenhet', 'work experience', 'experience', 'employment history',
]);
const EDUCATION_HEADINGS = new Set(['utbildning', 'education', 'studier', 'akademisk bakgrund']);
const SKILL_HEADINGS = new Set(['kompetenser', 'kompetens', 'fardigheter', 'skills', 'key skills', 'kunskaper']);
const LANGUAGE_HEADINGS = new Set(['sprak', 'languages', 'language skills']);
const ALL_HEADINGS = new Set([...WORK_HEADINGS, ...EDUCATION_HEADINGS, ...SKILL_HEADINGS, ...LANGUAGE_HEADINGS]);

function normalized(value: string): string {
  return value
    .toLocaleLowerCase('sv-SE')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[:：]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanedLine(value: string): string {
  return value.replace(/^\s*[•▪◦●◆*]+\s*/, '').replace(/\s+/g, ' ').trim();
}

function isHeading(value: string): boolean {
  return ALL_HEADINGS.has(normalized(value));
}

function section(lines: string[], headings: Set<string>): string[] {
  const start = lines.findIndex((line) => headings.has(normalized(line)));
  if (start < 0) return [];
  const result: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (isHeading(line)) break;
    if (line) result.push(line);
  }
  return result;
}

function unique<T>(values: T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const valueKey = key(value).toLocaleLowerCase('sv-SE');
    if (!valueKey || seen.has(valueKey)) return false;
    seen.add(valueKey);
    return true;
  });
}

function compact(value: string, max = 500): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

function periodIn(value: string): string {
  const match = value.match(/(?:19|20)\d{2}(?:\s*(?:-|–|—|till|to)\s*(?:(?:19|20)\d{2}|nuvarande|nu|present|pågående))?/i);
  return match?.[0]?.replace(/\s+/g, ' ').trim() ?? '';
}

function withoutPeriod(value: string): string {
  return compact((value ?? '').replace(/(?:19|20)\d{2}(?:\s*(?:-|–|—|till|to)\s*(?:(?:19|20)\d{2}|nuvarande|nu|present|pågående))?/gi, ''));
}

function rowParts(line: string): string[] {
  return line
    .split(/\s*(?:\||\t|\s+[—–]\s+|\s+[-]\s+)\s*/)
    .map((part) => compact(part))
    .filter(Boolean);
}

function workFromRows(lines: string[]): CvWorkProposal[] {
  const rows: CvWorkProposal[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const parts = rowParts(line);
    const period = periodIn(line);
    let role = '';
    let employer = '';
    if (parts.length >= 3 && period) {
      const nonPeriodParts = parts.filter((part) => !periodIn(part));
      if (nonPeriodParts.length >= 2) [role, employer] = nonPeriodParts;
    } else if (parts.length >= 2) {
      [role, employer] = parts.slice(0, 2);
    } else {
      const atMatch = /^(.+?)\s+(?:hos|på|at)\s+(.+?)(?:\s*[|—–-]\s*(.+))?$/i.exec(line);
      if (atMatch) {
        role = compact(atMatch[1]);
        employer = compact(withoutPeriod(atMatch[2]));
      }
    }
    role = compact(withoutPeriod(role));
    employer = compact(withoutPeriod(employer));
    if (!role || !employer || role.length > 120 || employer.length > 120) continue;

    const detail: string[] = [];
    for (const next of lines.slice(index + 1, index + 4)) {
      if (isHeading(next) || rowParts(next).length >= 2 || periodIn(next)) break;
      if (next.length > 8) detail.push(next);
    }
    rows.push({ employer, role, years: period, description: compact(detail.join(' ')) });
  }
  return unique(rows, (row) => `${row.role}|${row.employer}|${row.years}`);
}

function educationFromRows(lines: string[]): CvEducationProposal[] {
  const rows: CvEducationProposal[] = [];
  for (const line of lines) {
    const parts = rowParts(line);
    if (parts.length < 2) continue;
    const period = periodIn(line);
    const [school, degree] = parts.filter((part) => !periodIn(part));
    if (!school || !degree || school.length > 160 || degree.length > 160) continue;
    const level = /master|kandidat|bachelor|gymnasium|yrkes|certifikat|course|kurs/i.test(line)
      ? compact(parts.find((part) => /master|kandidat|bachelor|gymnasium|yrkes|certifikat|course|kurs/i.test(part)) ?? '')
      : '';
    rows.push({
      school: compact(withoutPeriod(school)),
      degree: compact(withoutPeriod(degree)),
      graduation_year: period,
      level,
    });
  }
  return unique(rows.filter((row) => row.school && row.degree), (row) => `${row.school}|${row.degree}|${row.graduation_year}`);
}

function listItems(lines: string[]): string[] {
  return unique(
    lines
      .flatMap((line) => line.split(/[,;•\n]/))
      .map((item) => compact(item, 100))
      .filter((item) => item.length >= 2 && item.length <= 100 && !/^[-—–]+$/.test(item)),
    (item) => item,
  ).slice(0, 40);
}

function languagesFromRows(lines: string[]): Array<{ name: string; level: string }> {
  const result = listItems(lines).map((item) => {
    const parens = /^(.+?)\s*\(([^)]+)\)$/.exec(item);
    if (parens) return { name: compact(parens[1], 80), level: compact(parens[2], 80) };
    const split = item.split(/\s+(?:—|–|-|:)\s+/, 2);
    return { name: compact(split[0], 80), level: compact(split[1] ?? '', 80) };
  }).filter((item) => item.name);
  return unique(result, (item) => item.name).slice(0, 12);
}

/** Extract only explicit sectioned CV rows. No model call and no guessing. */
export function extractCvOnboardingProposal(cvText: string): CvOnboardingProposal {
  if (!cvText.trim()) return EMPTY;
  const lines = cvText.split(/\r?\n/).map(cleanedLine);
  return {
    work: workFromRows(section(lines, WORK_HEADINGS)).slice(0, 12),
    education: educationFromRows(section(lines, EDUCATION_HEADINGS)).slice(0, 12),
    skills: listItems(section(lines, SKILL_HEADINGS)),
    languages: languagesFromRows(section(lines, LANGUAGE_HEADINGS)),
  };
}
