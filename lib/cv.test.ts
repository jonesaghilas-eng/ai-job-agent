import assert from 'node:assert/strict';
import test from 'node:test';
import { rebuildPdfPageText } from './cv';

test('rebuildPdfPageText preserves visual CV rows instead of flattening a PDF page', () => {
  assert.equal(rebuildPdfPageText([
    { str: 'ARBETSLIVSERFARENHET', x: 20, y: 700, width: 140, hasEOL: true },
    { str: 'Butikssäljare', x: 20, y: 670, width: 75, hasEOL: false },
    { str: 'Power', x: 120, y: 670, width: 35, hasEOL: false },
    { str: '2022–2024', x: 190, y: 670, width: 55, hasEOL: true },
    { str: 'Kundrådgivning', x: 20, y: 645, width: 85, hasEOL: true },
  ]), 'ARBETSLIVSERFARENHET\nButikssäljare Power 2022–2024\nKundrådgivning');
});
