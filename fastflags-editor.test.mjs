import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, highlightJson, validateFastFlags } from './fastflags-editor.js';

test('FastFlags highlighter matches GTK key/string/number/keyword/punctuation categories', () => {
  const html = highlightJson('{"FlagName":"hello","Count":12,"Enabled":true,"Value":null}');
  assert.match(html, /class="json-key"/);
  assert.match(html, /class="json-string"/);
  assert.match(html, /class="json-number"/);
  assert.match(html, /class="json-keyword"/);
  assert.match(html, /class="json-punct"/);
});

test('FastFlags highlighter does not emit markup from user JSON strings', () => {
  const html = highlightJson('{"name":"<img src=x onerror=1>&"}');
  assert.equal(html.includes('<img'), false);
  assert.match(html, /&lt;img/);
  assert.equal(escapeHtml('"\'&<>'), '&quot;&#39;&amp;&lt;&gt;');
});

test('FastFlags document must be a flat object of scalar JSON values', () => {
  assert.deepEqual(validateFastFlags('{"FFlagTest":true,"DFIntTest":90,"FStringTest":"yes"}'), {
    FFlagTest: true, DFIntTest: 90, FStringTest: 'yes'
  });
  assert.throws(() => validateFastFlags('[]'), /JSON object/);
  assert.throws(() => validateFastFlags('null'), /JSON object/);
  assert.throws(() => validateFastFlags('{"nested":{"value":1}}'), /scalars/);
  assert.throws(() => validateFastFlags('{broken'), SyntaxError);
});
