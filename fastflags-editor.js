export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch]);
}

// GTK's json_highlight scanner order, with Cordial's Adwaita token categories.
export function highlightJson(text) {
  let output = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if ('{}[]:,'.includes(c)) { output += `<span class="json-punct">${c}</span>`; i++; continue; }
    if (c === '"') {
      const start = i++;
      while (i < text.length) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i++] === '"') break;
      }
      const token = text.slice(start, i);
      let j = i; while (j < text.length && /\s/.test(text[j])) j++;
      output += `<span class="${text[j] === ':' ? 'json-key' : 'json-string'}">${escapeHtml(token)}</span>`;
      continue;
    }
    if (/[-0-9]/.test(c)) {
      const match = text.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (match) { output += `<span class="json-number">${match[0]}</span>`; i += match[0].length; continue; }
    }
    const keyword = ['true','false','null'].find(word => text.startsWith(word, i));
    if (keyword) { output += `<span class="json-keyword">${keyword}</span>`; i += keyword.length; continue; }
    output += escapeHtml(c); i++;
  }
  return output;
}

export function validateFastFlags(source) {
  const parsed = JSON.parse(String(source));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('FastFlags must be a JSON object.');
  if (Object.values(parsed).some(value => typeof value === 'object' && value !== null)) {
    throw new TypeError('FastFlags values must be JSON scalars (string, number, boolean, or null).');
  }
  return parsed;
}
