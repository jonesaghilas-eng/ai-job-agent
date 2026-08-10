import { describe, it } from 'node:test';
import assert from 'node:assert';
import { cssEscapeIdentifier, cssEscapeAttributeValue } from './css-escape';

describe('css-escape', () => {
  describe('cssEscapeIdentifier', () => {
    it('escapes characters that are invalid in CSS identifiers', () => {
      assert.equal(cssEscapeIdentifier('foo:bar'), 'foo\\:bar');
      assert.equal(cssEscapeIdentifier('foo.bar'), 'foo\\.bar');
      assert.equal(cssEscapeIdentifier('foo bar'), 'foo\\ bar');
      assert.equal(cssEscapeIdentifier('foo[bar]'), 'foo\\[bar\\]');
      assert.equal(cssEscapeIdentifier('a!b'), 'a\\!b');
    });

    it('escapes leading digits', () => {
      assert.equal(cssEscapeIdentifier('123'), '\\31 23');
      assert.equal(cssEscapeIdentifier('9foo'), '\\39 foo');
    });

    it('escapes a lone hyphen', () => {
      assert.equal(cssEscapeIdentifier('-'), '\\-');
    });

    it('escapes a hyphen followed by a digit', () => {
      assert.equal(cssEscapeIdentifier('-1foo'), '-\\31 foo');
    });

    it('leaves safe identifiers unchanged', () => {
      assert.equal(cssEscapeIdentifier('foo'), 'foo');
      assert.equal(cssEscapeIdentifier('foo-bar'), 'foo-bar');
      assert.equal(cssEscapeIdentifier('foo_bar_1'), 'foo_bar_1');
      assert.equal(cssEscapeIdentifier('FooBar'), 'FooBar');
    });

    it('escapes null and control characters', () => {
      assert.equal(cssEscapeIdentifier('\0foo'), '\uFFFDfoo');
      assert.equal(cssEscapeIdentifier('\x01foo'), '\\1 foo');
      assert.equal(cssEscapeIdentifier('\x7ffoo'), '\\7f foo');
    });
  });

  describe('cssEscapeAttributeValue', () => {
    it('escapes double quotes and backslashes', () => {
      assert.equal(cssEscapeAttributeValue('a"b'), 'a\\"b');
      assert.equal(cssEscapeAttributeValue('a\\b'), 'a\\\\b');
      assert.equal(cssEscapeAttributeValue('a\\"b'), 'a\\\\\\"b');
    });

    it('escapes line breaks as CSS hex escapes with a trailing space', () => {
      assert.equal(cssEscapeAttributeValue('a\nb'), 'a\\a b');
      assert.equal(cssEscapeAttributeValue('a\rb'), 'a\\d b');
      assert.equal(cssEscapeAttributeValue('a\n\rb'), 'a\\a \\d b');
      assert.equal(cssEscapeAttributeValue('a\fb'), 'a\\c b');
    });

    it('leaves ordinary values unchanged', () => {
      assert.equal(cssEscapeAttributeValue('foo'), 'foo');
      assert.equal(cssEscapeAttributeValue('foo:bar'), 'foo:bar');
      assert.equal(cssEscapeAttributeValue('foo bar'), 'foo bar');
      assert.equal(cssEscapeAttributeValue('foo[bar]'), 'foo[bar]');
    });
  });
});
