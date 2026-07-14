import type { Profile } from './profile';

export interface FieldStatus {
  field: string;
  present: boolean;
  value?: string;
  section: string;
}

export interface DocumentValidation {
  name: string;
  valid: boolean;
  error?: string;
}

export interface ProfileCompletenessReport {
  required: FieldStatus[];
  optional: FieldStatus[];
  missing: string[];
  documentValidation: DocumentValidation[];
  requiredScore: number;
  optionalScore: number;
  atsScore: number;
  atsNotes: string[];
}

function isPresent(value: string | undefined | null): boolean {
  return Boolean(value && value.trim());
}

function personalFields(profile: Profile): FieldStatus[] {
  const p = profile.personal;
  return [
    { field: 'name', present: isPresent(p.name || profile.user.name), value: p.name || profile.user.name || undefined, section: 'personal' },
    { field: 'address', present: isPresent(p.address), value: p.address, section: 'personal' },
    { field: 'city', present: isPresent(p.city), value: p.city, section: 'personal' },
    { field: 'postal_code', present: isPresent(p.postal_code), value: p.postal_code, section: 'personal' },
    { field: 'country', present: isPresent(p.country), value: p.country, section: 'personal' },
    { field: 'date_of_birth', present: isPresent(p.date_of_birth), value: p.date_of_birth, section: 'personal' },
    { field: 'personal_number', present: isPresent(p.personal_number), value: p.personal_number, section: 'personal' },
    { field: 'citizenship', present: isPresent(p.citizenship), value: p.citizenship, section: 'personal' },
  ];
}

function contactFields(profile: Profile): FieldStatus[] {
  const c = profile.contact;
  return [
    { field: 'email', present: isPresent(c.email || profile.user.email), value: c.email || profile.user.email || undefined, section: 'contact' },
    { field: 'phone', present: isPresent(c.phone), value: c.phone, section: 'contact' },
    { field: 'linkedin', present: isPresent(c.linkedin), value: c.linkedin, section: 'contact' },
    { field: 'github', present: isPresent(c.github), value: c.github, section: 'contact' },
    { field: 'portfolio', present: isPresent(c.portfolio || c.website), value: c.portfolio || c.website, section: 'contact' },
  ];
}

function cvField(profile: Profile): FieldStatus {
  const hasText = isPresent(profile.user.cv_text);
  const hasFile = isPresent(profile.user.cv_file);
  return {
    field: 'cv',
    present: hasText || hasFile,
    value: profile.user.cv_filename || (hasText ? 'CV-text' : undefined),
    section: 'cv',
  };
}

function educationField(profile: Profile): FieldStatus {
  const hasOne = profile.education.some(
    (e) => isPresent(e.school) && isPresent(e.degree) && isPresent(e.level),
  );
  return {
    field: 'education',
    present: hasOne,
    value: hasOne ? profile.education[0].degree : undefined,
    section: 'education',
  };
}

function workField(profile: Profile): FieldStatus {
  const hasOne = profile.work.some(
    (w) => isPresent(w.employer) && isPresent(w.role) && isPresent(w.years),
  );
  return {
    field: 'work_experience',
    present: hasOne,
    value: hasOne ? `${profile.work[0].role} @ ${profile.work[0].employer}` : undefined,
    section: 'work',
  };
}

function skillField(profile: Profile): FieldStatus {
  const hasOne = profile.skills.length > 0;
  return {
    field: 'skills',
    present: hasOne,
    value: hasOne ? profile.skills.map((s) => s.name).join(', ') : undefined,
    section: 'skills',
  };
}

function languageField(profile: Profile): FieldStatus {
  const hasOne = profile.languages.length > 0;
  return {
    field: 'languages',
    present: hasOne,
    value: hasOne ? profile.languages.map((l) => l.name).join(', ') : undefined,
    section: 'languages',
  };
}

function coverLetterField(profile: Profile): FieldStatus {
  return {
    field: 'cover_letter_template',
    present: profile.coverLetters.length > 0,
    value: profile.coverLetters[0]?.title,
    section: 'cover_letter',
  };
}

function documentsValidation(profile: Profile): DocumentValidation[] {
  const validations: DocumentValidation[] = [];
  for (const doc of profile.documents) {
    const errors: string[] = [];
    if (!isPresent(doc.name)) errors.push('missing name');
    if (!isPresent(doc.filename)) errors.push('missing filename');
    if (!isPresent(doc.mime)) errors.push('missing mime type');
    if (!isPresent(doc.file)) errors.push('missing file data');
    validations.push({
      name: doc.name || doc.filename || 'document',
      valid: errors.length === 0,
      error: errors.length ? errors.join(', ') : undefined,
    });
  }
  return validations;
}

/**
 * Compute a completeness report for the user's profile.
 * The ATS score is a heuristic: it rewards completed required fields,
 * professional contact links, skills, languages, and a non-empty CV.
 */
export function getProfileCompleteness(profile: Profile): ProfileCompletenessReport {
  const required = [
    ...personalFields(profile),
    ...contactFields(profile).filter((f) => ['email', 'phone'].includes(f.field)),
    cvField(profile),
    educationField(profile),
    workField(profile),
    skillField(profile),
    languageField(profile),
  ];

  const optional = [
    ...contactFields(profile).filter((f) => ['linkedin', 'github', 'portfolio'].includes(f.field)),
    coverLetterField(profile),
  ];

  const missing = required.filter((r) => !r.present).map((r) => `${r.section}.${r.field}`);
  const documentValidation = documentsValidation(profile);

  const requiredTotal = required.length;
  const requiredPresent = required.filter((r) => r.present).length;
  const requiredScore = requiredTotal === 0 ? 0 : Math.round((requiredPresent / requiredTotal) * 100);

  const optionalTotal = optional.length;
  const optionalPresent = optional.filter((o) => o.present).length;
  const optionalScore = optionalTotal === 0 ? 0 : Math.round((optionalPresent / optionalTotal) * 100);

  const atsNotes: string[] = [];
  let atsScore = 0;

  // Base completion
  atsScore += requiredPresent * 5;

  // CV length and quality
  const cvText = profile.user.cv_text || '';
  if (cvText.trim().length > 500) atsScore += 5;
  if (cvText.trim().length > 1500) atsScore += 5;
  if (cvText.trim().length > 3000) atsScore += 5;
  if (cvField(profile).present && documentValidation.every((d) => d.valid)) atsScore += 5;

  // Professional contact links
  if (profile.contact.linkedin) atsScore += 5;
  if (profile.contact.github) atsScore += 3;
  if (profile.contact.portfolio || profile.contact.website) atsScore += 3;

  // Skills and languages
  if (profile.skills.length >= 3) atsScore += 5;
  if (profile.languages.length >= 2) atsScore += 5;

  // Multiple experiences and education
  if (profile.work.length >= 2) atsScore += 5;
  if (profile.education.length >= 1) atsScore += 5;

  // Missing core fields hurt
  if (!profile.contact.email && !profile.user.email) {
    atsScore -= 10;
    atsNotes.push('Email is missing — most ATSs reject applications without contact email.');
  }
  if (!profile.contact.phone) {
    atsNotes.push('Phone is missing — some portals require a phone number.');
  }
  if (!profile.user.cv_text && !profile.user.cv_file) {
    atsScore -= 20;
    atsNotes.push('CV is missing — upload a CV to improve ATS compatibility.');
  }
  if (profile.skills.length === 0) {
    atsNotes.push('Add skills so ATS keyword filters can match your profile.');
  }

  atsScore = Math.max(0, Math.min(100, atsScore));

  return {
    required,
    optional,
    missing,
    documentValidation,
    requiredScore,
    optionalScore,
    atsScore,
    atsNotes,
  };
}
