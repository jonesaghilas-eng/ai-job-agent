import assert from 'node:assert/strict';
import test from 'node:test';
import { extractText, getDocumentProxy } from 'unpdf';
import { buildGeneratedCvPdf } from './generated-cv-pdf';

test('generated application PDF is valid, styled and preserves Swedish text', async () => {
  const bytes = buildGeneratedCvPdf({
    name: 'Zina Åström',
    email: 'zina@example.test',
    cvText: [
      'Butikssäljare',
      '',
      'PROFIL',
      'Pålitlig rådgivare med erfarenhet av försäljning och kundservice.',
      '',
      'ERFARENHET',
      'Säljare — Exempel AB — 2022-2025',
      '• Hjälpte kunder att välja rätt lösning.',
    ].join('\n'),
  });
  assert.equal(bytes.subarray(0, 8).toString('latin1'), '%PDF-1.4');
  assert.match(bytes.toString('latin1'), /\/Helvetica-Bold/);
  assert.match(bytes.toString('latin1'), /\/WinAnsiEncoding/);
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const parsed = await extractText(pdf, { mergePages: true });
  assert.match(parsed.text, /Zina Åström/);
  assert.match(parsed.text, /ERFARENHET/);
  assert.match(parsed.text, /försäljning/);
});
