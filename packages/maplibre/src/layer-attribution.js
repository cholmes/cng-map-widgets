// @cngeo/maplibre -- attribution for layers.
//
// "Attribution and share-alike are always displayed" is a rule of this
// project (design call #11). For layers MapLibre draws, the natural place is
// MapLibre's own attribution control, which shows the `attribution` string of
// every source in use -- and sets that string as HTML.
//
// A layer's attribution comes from a remote collection document. This module
// is the ONE place that text becomes markup, so it is the one place that
// escapes it, and the one place a credit's `url` is checked before it becomes
// a link. Everything else in the layer code writes text with `textContent`.
//
// There are two kinds of input, and they cannot be treated alike:
//
//   a credit from a `LayerSpec.attribution` entry is TEXT, and is escaped
//   whole (`attributionHtml`);
//
//   a `sources[].attribution` a published MapLibre style supplies for itself
//   is HTML by MapLibre convention -- `<a href="…">© OpenStreetMap</a>` is
//   what every basemap style carries -- so escaping it whole would show the
//   tags. It is SANITISED instead (`sanitizeAttributionHtml`): text and
//   `<a>` elements with a safe href survive, every other tag and attribute
//   is dropped. Before that, such a string went to `map.addSource()`
//   untouched and MapLibre set it as `innerHTML`.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

/** A named or numeric character reference, which must NOT be escaped again. */
const ENTITY = /^&(?:[a-zA-Z][a-zA-Z0-9]{1,30}|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});/;

/** Escape text, leaving well-formed entities (`&copy;`, `&#169;`) as they are. */
function escapeText(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '&') {
      const match = ENTITY.exec(text.slice(i));
      if (match) {
        out += match[0];
        i += match[0].length - 1;
        continue;
      }
      out += '&amp;';
      continue;
    }
    out += ESCAPES[ch] ?? ch;
  }
  return out;
}

const HREF = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** An absolute http(s) URL, or null. Anything else (`javascript:`, `data:`, junk) is not linked. */
function safeHref(url) {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Attribution entries as one line of safe HTML: `Name (LICENCE, share-alike) | …`.
 * A name links to its `url` only when that is http(s). Duplicate credits are
 * stated once. Returns `''` when there is nothing to credit.
 * @param {{ text?: string, license?: string, url?: string, shareAlike?: boolean, share_alike?: boolean }[]|undefined} attribution
 * @returns {string}
 */
export function attributionHtml(attribution) {
  const seen = new Set();
  const parts = [];
  for (const a of Array.isArray(attribution) ? attribution : []) {
    if (!a || typeof a !== 'object') continue;
    const name = typeof a.text === 'string' ? a.text.trim() : '';
    const licence = typeof a.license === 'string' ? a.license.trim() : '';
    if (!name && !licence) continue;
    const href = safeHref(a.url);
    const shareAlike = Boolean(a.shareAlike ?? a.share_alike);
    const label = name
      ? href
        ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`
        : escapeHtml(name)
      : '';
    const terms = [licence ? escapeHtml(licence) : '', shareAlike ? 'share-alike' : ''].filter(Boolean).join(', ');
    const html = [label, terms ? `(${terms})` : ''].filter(Boolean).join(' ');
    if (seen.has(html)) continue;
    seen.add(html);
    parts.push(html);
  }
  return parts.join(' | ');
}

/**
 * A style-supplied attribution string reduced to what is safe to set as
 * markup: its text (escaped, with well-formed entities kept), and `<a>`
 * elements whose `href` is http(s), re-emitted with only that href and a safe
 * `target`/`rel`. Every other tag, and every other attribute, is dropped --
 * including the CONTENTS of a `<script>` or `<style>` element.
 * @param {unknown} html
 * @returns {string} `''` when nothing of it survives.
 */
export function sanitizeAttributionHtml(html) {
  if (typeof html !== 'string' || !html.trim()) return '';
  let out = '';
  let open = false; // inside an <a> we emitted
  let muted = null; // inside <script>/<style>: drop the text too
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    // No tag start left, or a `<` with no `>` after it: the rest is text.
    const gt = lt === -1 ? -1 : html.indexOf('>', lt + 1);
    if (lt === -1 || gt === -1) {
      if (!muted) out += escapeText(html.slice(i));
      break;
    }
    if (!muted) out += escapeText(html.slice(i, lt));
    const tag = html.slice(lt + 1, gt);
    const name = /^\/?\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tag)?.[1]?.toLowerCase();
    const closing = tag.startsWith('/');
    if (muted) {
      if (closing && name === muted) muted = null;
    } else if (!closing && (name === 'script' || name === 'style')) {
      muted = name;
    } else if (name === 'a') {
      if (closing) {
        if (open) out += '</a>';
        open = false;
      } else if (!open) {
        // A nested <a> is dropped (its text is kept): one anchor, one close.
        const m = HREF.exec(tag);
        const href = safeHref(m?.[1] ?? m?.[2] ?? m?.[3]);
        if (href) {
          out += `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`;
          open = true;
        }
      }
    }
    i = gt + 1;
  }
  if (open) out += '</a>';
  return out.trim() === '' || out.replace(/<[^>]*>/g, '').trim() === '' ? '' : out;
}

/**
 * A copy of a plan's sources with the layer's credit on each one that does
 * not already carry its own. A published style may credit its source itself,
 * and MapLibre sets that string as HTML, so the style's own string is
 * sanitised here rather than passed through -- and if nothing of it survives,
 * the layer's own credit is used after all.
 * @param {Record<string, any>} sources
 * @param {object[]} attribution
 */
export function creditSources(sources, attribution) {
  const html = attributionHtml(attribution);
  return Object.fromEntries(
    Object.entries(sources).map(([id, def]) => {
      const own = sanitizeAttributionHtml(def.attribution);
      if (own) return [id, { ...def, attribution: own }];
      return [id, html ? { ...def, attribution: html } : def];
    }),
  );
}
