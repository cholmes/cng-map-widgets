import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attributionHtml, creditSources, sanitizeAttributionHtml } from '../src/layer-attribution.js';

// Attribution text comes from remote collection documents and ends up in
// MapLibre's attribution control, which sets it as HTML. This is the one
// place layer text becomes markup, so it is the one place that must escape.

test('text, licence and a link, escaped', () => {
  const html = attributionHtml([{ text: 'UNOSAT', license: 'CC-BY-4.0', url: 'https://unosat.org' }]);
  // The href is the URL as parsed (normalised), not the string as given.
  assert.equal(html, '<a href="https://unosat.org/" target="_blank" rel="noopener noreferrer">UNOSAT</a> (CC-BY-4.0)');
});

test('markup in text or licence is escaped, never interpreted', () => {
  const html = attributionHtml([{ text: '<img src=x onerror=alert(1)>', license: '"><script>alert(2)</script>' }]);
  assert.doesNotMatch(html, /<img|<script/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&quot;&gt;&lt;script&gt;/);
});

test('a url that is not http(s) is never made a link', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'ftp://x/y', ' javascript:alert(1)', 'not a url']) {
    const html = attributionHtml([{ text: 'X', license: 'CC0-1.0', url }]);
    assert.doesNotMatch(html, /href/, url);
    assert.equal(html, 'X (CC0-1.0)');
  }
});

test('a quote in a url cannot break out of the href', () => {
  const html = attributionHtml([{ text: 'X', url: 'https://example.org/"onmouseover="alert(1)' }]);
  assert.doesNotMatch(html, /"onmouseover="/);
});

test('share-alike is stated, from either key style', () => {
  assert.match(attributionHtml([{ text: 'S2', license: 'CC-BY-SA-3.0-IGO', shareAlike: true }]), /share-alike/);
  assert.match(attributionHtml([{ text: 'OSM', license: 'ODbL-1.0', share_alike: true }]), /share-alike/);
  assert.doesNotMatch(attributionHtml([{ text: 'X', license: 'CC-BY-4.0', shareAlike: false, share_alike: false }]), /share-alike/);
});

test('several credits are joined; duplicates are stated once; none gives an empty string', () => {
  const a = { text: 'A', license: 'CC0-1.0' };
  assert.equal(attributionHtml([a, { text: 'B' }, a]), 'A (CC0-1.0) | B');
  assert.equal(attributionHtml([]), '');
  assert.equal(attributionHtml(undefined), '');
  assert.equal(attributionHtml([{}, null]), '');
});

// --- a published style's OWN source attribution --------------------------
//
// MapLibre's convention is that `sources[].attribution` is HTML (every
// basemap style carries `<a href="…">© OpenStreetMap</a>`), and MapLibre
// sets it as innerHTML. It comes from a third-party style document, so it is
// sanitised here rather than escaped whole or passed through.

test('a legitimate OSM-style credit survives as a working link', () => {
  const out = sanitizeAttributionHtml('&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors');
  assert.equal(out, '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors');
});

test('well-formed character entities are kept, a bare ampersand is escaped', () => {
  assert.equal(sanitizeAttributionHtml('&copy; &#169; &#xA9; A &amp; B'), '&copy; &#169; &#xA9; A &amp; B');
  assert.equal(sanitizeAttributionHtml('Rock & Roll'), 'Rock &amp; Roll');
});

test('every tag but a safe <a> is dropped, and so are its attributes', () => {
  for (const [input, forbidden] of [
    ['<img src=x onerror=alert(1)>Credit', /<img|onerror/],
    ['<a href="javascript:alert(1)">Credit</a>', /href|javascript/],
    ['<a href="https://ok.example" onclick="alert(1)" style="x">Credit</a>', /onclick|style=/],
    ['<span style="position:fixed">Credit</span>', /<span|style/],
    ['<svg><use href="#x"/></svg>Credit', /<svg|<use/],
    ['<a href="https://ok.example"><a href="https://two.example">Credit</a></a>', /two\.example/],
    ['Credit <b>bold', /<b>/],
    ['<iframe src="https://evil.example">Credit', /<iframe/],
  ]) {
    const out = sanitizeAttributionHtml(input);
    assert.doesNotMatch(out, forbidden, input);
    assert.match(out, /Credit/, input);
  }
});

test('the text of a script or style element is dropped with its tag', () => {
  assert.equal(sanitizeAttributionHtml('<script>alert(1)</script>'), '');
  assert.equal(sanitizeAttributionHtml('<style>body{}</style>Credit'), 'Credit');
  assert.doesNotMatch(sanitizeAttributionHtml('A<script>alert(1)</script>B'), /alert/);
});

test('a safe <a> is closed even when the style did not close it', () => {
  const out = sanitizeAttributionHtml('<a href="https://ok.example">Credit');
  assert.equal(out, '<a href="https://ok.example/" target="_blank" rel="noopener noreferrer">Credit</a>');
});

test('nothing worth showing gives an empty string', () => {
  for (const input of ['', '   ', undefined, null, 42, '<img src=x>', '<a href="https://x.example"></a>']) {
    assert.equal(sanitizeAttributionHtml(input), '', String(input));
  }
});

test("creditSources sanitises a style's own credit, and falls back to the layer's when nothing survives", () => {
  const credit = [{ text: 'OCHA', license: 'CC-BY-4.0' }];
  const hostile = creditSources({ a: { type: 'vector', attribution: '<img src=x onerror=alert(1)><a href="javascript:alert(2)">Map data</a>' } }, credit);
  assert.doesNotMatch(hostile.a.attribution, /<img|javascript|onerror/);
  assert.match(hostile.a.attribution, /Map data/);

  // Nothing of it survives: the layer's own credit is used after all.
  const empty = creditSources({ a: { type: 'vector', attribution: '<img src=x onerror=alert(1)>' } }, credit);
  assert.match(empty.a.attribution, /OCHA/);

  // No style credit at all: unchanged behaviour.
  assert.match(creditSources({ a: { type: 'vector' } }, credit).a.attribution, /OCHA/);
  assert.equal('attribution' in creditSources({ a: { type: 'vector' } }, []).a, false);
});
