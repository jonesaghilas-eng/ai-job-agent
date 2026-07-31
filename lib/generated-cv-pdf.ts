type PdfLine = {
  text: string;
  font: 'regular' | 'bold';
  size: number;
  leading: number;
  indent: number;
  color: [number, number, number];
  spaceBefore: number;
  rule?: boolean;
};

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN_X = 50;
const TOP = 790;
const BOTTOM = 48;

function winAnsi(input: string): string {
  return input
    .replace(/[–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…/g, '...')
    .normalize('NFC')
    .replace(/[^\x20-\x7e\xA0-\xFF]/g, '');
}

function escapePdfText(input: string): string {
  let output = '';
  for (const char of winAnsi(input)) {
    const code = char.charCodeAt(0);
    if (char === '\\' || char === '(' || char === ')') output += `\\${char}`;
    else if (code >= 0x80) output += `\\${code.toString(8).padStart(3, '0')}`;
    else output += char;
  }
  return output;
}

function wrapLine(text: string, maxChars: number): string[] {
  const words = winAnsi(text).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return [''];
  const result: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) current = word;
    else if (`${current} ${word}`.length <= maxChars) current = `${current} ${word}`;
    else {
      result.push(current);
      current = word;
    }
  }
  if (current) result.push(current);
  return result;
}

const SECTION = /^(PROFIL|ERFARENHET|KOMPETENSER|UTBILDNING|SPRÅK|CERTIFIERINGAR|PROJECTS?|EXPERIENCE|EDUCATION|SKILLS|SUMMARY)$/i;

function styledBody(cvText: string): PdfLine[] {
  const lines: PdfLine[] = [];
  let section = '';
  for (const raw of cvText.split(/\r?\n/)) {
    const clean = raw.trim();
    if (!clean) {
      lines.push({ text: '', font: 'regular', size: 9.5, leading: 7, indent: 0, color: [0.18, 0.21, 0.25], spaceBefore: 0 });
      continue;
    }
    if (SECTION.test(clean)) {
      section = clean.toUpperCase();
      lines.push({ text: section, font: 'bold', size: 11, leading: 15, indent: 0, color: [0.08, 0.25, 0.32], spaceBefore: 8, rule: true });
      continue;
    }
    const bullet = /^[•*-]\s*/.test(clean);
    const text = bullet ? clean.replace(/^[•*-]\s*/, '') : clean;
    const experienceLead = !bullet && section === 'ERFARENHET' && /\s[-—]\s/.test(clean);
    const educationLead = !bullet && section === 'UTBILDNING';
    const font = experienceLead || educationLead ? 'bold' : 'regular';
    const size = font === 'bold' ? 9.8 : 9.4;
    const max = bullet ? 88 : 96;
    wrapLine(text, max).forEach((part, index) => {
      lines.push({
        text: bullet && index === 0 ? `•  ${part}` : bullet ? `   ${part}` : part,
        font,
        size,
        leading: 13,
        indent: bullet ? 10 : 0,
        color: [0.17, 0.20, 0.24],
        spaceBefore: index === 0 && (experienceLead || educationLead) ? 3 : 0,
      });
    });
  }
  return lines;
}

function paginate(lines: PdfLine[]): PdfLine[][] {
  const pages: PdfLine[][] = [];
  let page: PdfLine[] = [];
  let y = TOP - 82;
  for (const line of lines) {
    const required = line.leading + line.spaceBefore + (line.rule ? 4 : 0);
    if (page.length && y - required < BOTTOM) {
      pages.push(page);
      page = [];
      y = TOP - 24;
    }
    page.push(line);
    y -= required;
  }
  if (page.length || pages.length === 0) pages.push(page);
  return pages;
}

function textCommand(line: PdfLine, y: number): string {
  const [r, g, b] = line.color;
  const font = line.font === 'bold' ? 'F2' : 'F1';
  return [
    `${r} ${g} ${b} rg`,
    `BT /${font} ${line.size} Tf ${MARGIN_X + line.indent} ${y} Td (${escapePdfText(line.text)}) Tj ET`,
  ].join('\n');
}

function pageStream(args: {
  name: string;
  email: string;
  page: PdfLine[];
  pageIndex: number;
  pageCount: number;
}): string {
  const commands: string[] = [];
  let y = TOP;
  if (args.pageIndex === 0) {
    commands.push('0.08 0.25 0.32 rg', `BT /F2 22 Tf ${MARGIN_X} ${y} Td (${escapePdfText(args.name)}) Tj ET`);
    y -= 25;
    if (args.email) {
      commands.push('0.34 0.39 0.43 rg', `BT /F1 9.5 Tf ${MARGIN_X} ${y} Td (${escapePdfText(args.email)}) Tj ET`);
    }
    y -= 22;
    commands.push('0.78 0.82 0.84 RG 0.7 w', `${MARGIN_X} ${y} m ${PAGE_WIDTH - MARGIN_X} ${y} l S`);
    y -= 26;
  } else {
    commands.push('0.34 0.39 0.43 rg', `BT /F1 8 Tf ${MARGIN_X} ${TOP} Td (${escapePdfText(args.name)}) Tj ET`);
    y = TOP - 24;
  }

  for (const line of args.page) {
    y -= line.spaceBefore;
    if (line.rule) {
      commands.push('0.83 0.86 0.87 RG 0.5 w', `${MARGIN_X} ${y - 3} m ${PAGE_WIDTH - MARGIN_X} ${y - 3} l S`);
    }
    if (line.text) commands.push(textCommand(line, y));
    y -= line.leading + (line.rule ? 4 : 0);
  }
  commands.push('0.48 0.52 0.55 rg', `BT /F1 7.5 Tf ${PAGE_WIDTH - 92} 28 Td (${args.pageIndex + 1} / ${args.pageCount}) Tj ET`);
  return commands.join('\n');
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'latin1');
}

/** A small deterministic, ATS-readable A4 renderer with no runtime dependency. */
export function buildGeneratedCvPdf(args: { name?: string | null; email?: string | null; cvText: string }): Buffer {
  const name = winAnsi(args.name?.trim() || 'CV');
  const email = winAnsi(args.email?.trim() || '');
  const pages = paginate(styledBody(args.cvText));
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 3 + index * 2);
  const contentIds = pages.map((_, index) => 4 + index * 2);
  const regularFontId = 3 + pages.length * 2;
  const boldFontId = regularFontId + 1;

  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  pages.forEach((page, index) => {
    const stream = pageStream({ name, email, page, pageIndex: index, pageCount: pages.length });
    objects[pageIds[index]] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 ${regularFontId} 0 R /F2 ${boldFontId} 0 R >> >> /Contents ${contentIds[index]} 0 R >>`;
    objects[contentIds[index]] = `<< /Length ${byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  });
  objects[regularFontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[boldFontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';

  let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = byteLength(pdf);
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = byteLength(pdf);
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) {
    pdf += `${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
