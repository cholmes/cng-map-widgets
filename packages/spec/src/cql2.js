// @cngeo/spec -- the CQL2-Text subset the stac-mosaic extension's
// `mosaic:default.filter` is written in, parsed into the ONE predicate
// vocabulary this package already defines (design doc §2.2's `Predicate`,
// which `@cngeo/extract-core`'s `predicate.js` executes and `prune.js`
// pushes down to row-group statistics).
//
// WHY THIS PACKAGE. The same three reasons `conditions.js`'s header gives,
// applied to a published rule rather than to a typed one:
//
//   - it CONSTRUCTS a predicate and never reads a file, evaluates one, or
//     touches the network; its only import is this file's own text;
//   - a UI has to reach it. `@cngeo/maplibre` depends on `@cngeo/spec` and
//     not on `@cngeo/extract-core`, and the seamless raster layer's slice
//     switcher and its "showing" indicator both say the rule in words;
//   - `@cngeo/extract-core` re-exports every name here, the way it already
//     re-exports `CngError` and the condition model, so a consumer that only
//     knows that package imports it from one place.
//
// WHAT IT IS FOR. `mosaic:default` is "the default view is a saved query"
// (plan D4). `parseCql2Text` turns the saved half into `where`, and -- when
// the rule is a flat AND of property-against-literal comparisons, which
// every rule in the extension's own examples is -- also into CONDITION ROWS
// a `QueryBuilderControl` can show and edit. That is the whole of the
// "one predicate model" claim for the published rule: a reader who opens the
// query panel sees the publisher's default already in it, and narrowing it
// composes through `filterFromConditions({ base })` rather than replacing it.
//
// THE SUBSET. Exactly the extension's "Required" table (README §"The CQL2-text
// subset"): Basic CQL2 plus the advanced comparison operators, in the text
// encoding, restricted to property-against-literal comparisons.
//
//   logical     A AND B, A OR B, NOT A, parentheses
//   comparison  prop = v, <>, !=, <, <=, >, >=
//   null        prop IS NULL, prop IS NOT NULL
//   membership  prop IN (v1, v2, ...), prop NOT IN (...)
//   range       prop BETWEEN lo AND hi
//   pattern     prop LIKE 'pat', prop NOT LIKE 'pat'
//   literals    numbers, 'single-quoted strings' (with '' for a quote),
//               TRUE/FALSE, DATE('2024-07-01'), TIMESTAMP('...Z')
//   properties  a bare identifier (a colon is legal: `eo:cloud_cover`), or a
//               "double-quoted identifier"
//
// Everything the extension excludes is REFUSED by name rather than
// approximated: spatial and temporal operators, property-to-property
// comparison, arithmetic and functions, array operators, cql2-json. A
// publisher who exceeds the subset gets `ok: false` and a reason, and the
// seamless layer then draws the collection with NO default filter rather
// than with a filter that means something else.
//
// ONE KNOWN DIVERGENCE, which the extension itself documents and asks
// publishers to avoid: SQL's three-valued logic and this package's
// two-valued `evaluatePredicate` agree on every bare comparison (a NULL row
// fails `eo:cloud_cover < 20` on both sides) but disagree under an explicit
// `NOT`, where SQL drops the row and `not` of `false` keeps it. `NOT` is
// parsed, and a parse that contains one carries `warnings: ['not-null-logic']`
// so a view can say so.

/** Operators whose spelling is longer than one character; longest first so `<=` is not read as `<`. */
const SYMBOLS = ['<>', '<=', '>=', '!=', '=', '<', '>'];

/** CQL2 spells inequality `<>`; the predicate vocabulary spells it `!=`. */
const COMPARE = Object.freeze({ '=': '=', '<>': '!=', '!=': '!=', '<': '<', '<=': '<=', '>': '>', '>=': '>=' });

const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'IS', 'NULL', 'IN', 'BETWEEN', 'LIKE', 'TRUE', 'FALSE', 'DATE', 'TIMESTAMP']);

// A bare CQL2 identifier. A colon is a legal identifier character in CQL2,
// which is the whole reason `eo:cloud_cover < 20` needs no quoting; a dot is
// accepted too, because an item-mirror column may be a struct path.
const IDENT = /^[A-Za-z_][A-Za-z0-9_:.]*/;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;

/**
 * The reasons a filter is refused. Each is a stable string a view may key a
 * message off; the message itself is not API.
 */
export const CQL2_REFUSALS = Object.freeze({
  EMPTY: 'empty',
  SYNTAX: 'syntax',
  /** `filter-lang` names a language this parser does not read (cql2-json, say). */
  UNSUPPORTED_LANG: 'unsupported-lang',
  NOT_A_PROPERTY: 'not-a-property',
  NOT_A_LITERAL: 'not-a-literal',
  PROPERTY_TO_PROPERTY: 'property-to-property',
  FUNCTION: 'function',
  SPATIAL: 'spatial',
  TEMPORAL: 'temporal',
  ARITHMETIC: 'arithmetic',
  ARRAY: 'array',
  TRAILING: 'trailing',
});

// The excluded constructs, recognised by name so the refusal says WHICH rule
// of the extension the publisher broke rather than "syntax error at 14".
const SPATIAL_FUNCTIONS = new Set(['S_INTERSECTS', 'S_CONTAINS', 'S_WITHIN', 'S_DISJOINT', 'S_EQUALS', 'S_TOUCHES', 'S_OVERLAPS', 'S_CROSSES']);
const TEMPORAL_FUNCTIONS = new Set([
  'T_INTERSECTS',
  'T_AFTER',
  'T_BEFORE',
  'T_DURING',
  'T_EQUALS',
  'T_CONTAINS',
  'T_OVERLAPS',
  'T_STARTS',
  'T_FINISHES',
  'INTERVAL',
]);
const ARRAY_FUNCTIONS = new Set(['A_CONTAINS', 'A_CONTAINEDBY', 'A_EQUALS', 'A_OVERLAPS']);
const CASE_FUNCTIONS = new Set(['CASEI', 'ACCENTI']);

/** @typedef {{ type: string, value?: any, at: number }} Cql2Token */

/**
 * Split CQL2-text into tokens. Throws a plain `Error` carrying `.reason` and
 * `.at`, which `parseCql2Text` turns into a refusal.
 * @param {string} text
 * @returns {Cql2Token[]}
 */
function tokenize(text) {
  /** @type {Cql2Token[]} */
  const tokens = [];
  let i = 0;
  const fail = (reason, at) => {
    const err = new Error(`CQL2: ${reason} at ${at}`);
    /** @type {any} */ (err).reason = reason;
    /** @type {any} */ (err).at = at;
    throw err;
  };
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      tokens.push({ type: ch, at: i });
      i++;
      continue;
    }
    if (ch === "'") {
      // '' inside a string is one quote (CQL2's own escape, and SQL's).
      let out = '';
      let j = i + 1;
      for (;;) {
        if (j >= text.length) fail(CQL2_REFUSALS.SYNTAX, i);
        if (text[j] === "'") {
          if (text[j + 1] === "'") {
            out += "'";
            j += 2;
            continue;
          }
          j++;
          break;
        }
        out += text[j];
        j++;
      }
      tokens.push({ type: 'string', value: out, at: i });
      i = j;
      continue;
    }
    if (ch === '"') {
      const end = text.indexOf('"', i + 1);
      if (end === -1) fail(CQL2_REFUSALS.SYNTAX, i);
      tokens.push({ type: 'ident', value: text.slice(i + 1, end), at: i });
      i = end + 1;
      continue;
    }
    // Arithmetic is excluded, and saying so by name beats "syntax error":
    // `+`/`-` only ever start a number here, which the NUMBER match below
    // accepts only where a value is expected.
    if (ch === '*' || ch === '/' || ch === '%' || ch === '^') fail(CQL2_REFUSALS.ARITHMETIC, i);
    const symbol = SYMBOLS.find((s) => text.startsWith(s, i));
    if (symbol) {
      tokens.push({ type: 'compare', value: symbol, at: i });
      i += symbol.length;
      continue;
    }
    const number = NUMBER.exec(text.slice(i));
    // A leading sign belongs to a number only where a value may start; after
    // an identifier or a `)` it is arithmetic, which is excluded.
    if (number && !(/^[+-]/.test(number[0]) && ['ident', 'number', 'string', ')'].includes(tokens.at(-1)?.type))) {
      tokens.push({ type: 'number', value: Number(number[0]), at: i });
      i += number[0].length;
      continue;
    }
    // A `+` or `-` that did not start a number is an arithmetic operator, and
    // naming it beats "syntax error at 6".
    if (number || ch === '+' || ch === '-') fail(CQL2_REFUSALS.ARITHMETIC, i);
    const ident = IDENT.exec(text.slice(i));
    if (ident) {
      const word = ident[0];
      const upper = word.toUpperCase();
      tokens.push(KEYWORDS.has(upper) ? { type: upper, at: i } : { type: 'ident', value: word, at: i });
      i += word.length;
      continue;
    }
    fail(CQL2_REFUSALS.SYNTAX, i);
  }
  return tokens;
}

/**
 * Parse the subset. Throws the same way `tokenize` does; `parseCql2Text`
 * catches it.
 * @param {Cql2Token[]} tokens
 */
function parseTokens(tokens) {
  let at = 0;
  const warnings = new Set();
  const peek = () => tokens[at];
  const next = () => tokens[at++];
  const fail = (reason) => {
    const err = new Error(`CQL2: ${reason}`);
    /** @type {any} */ (err).reason = reason;
    /** @type {any} */ (err).at = peek()?.at ?? -1;
    throw err;
  };
  const expect = (type) => {
    if (peek()?.type !== type) fail(CQL2_REFUSALS.SYNTAX);
    return next();
  };

  /** A literal value: a number, a string, TRUE/FALSE, DATE(...) or TIMESTAMP(...). */
  function literal() {
    const token = peek();
    if (!token) fail(CQL2_REFUSALS.NOT_A_LITERAL);
    if (token.type === 'number' || token.type === 'string') return next().value;
    if (token.type === 'TRUE' || token.type === 'FALSE') return next().type === 'TRUE';
    if (token.type === 'DATE' || token.type === 'TIMESTAMP') {
      next();
      expect('(');
      const text = expect('string').value;
      expect(')');
      const ms = Date.parse(text);
      if (!Number.isFinite(ms)) fail(CQL2_REFUSALS.NOT_A_LITERAL);
      // A `Date`, not epoch milliseconds: hyparquet decodes a DATE/TIMESTAMP
      // column to a `Date`, and `compareScalar` unwraps either side. The same
      // choice `conditions.js` makes, for the same reason.
      return new Date(ms);
    }
    if (token.type === 'ident') {
      // `a = b`: a comparison of two properties, which the extension excludes
      // (not expressible in the client predicate model, not pushable to a
      // row-group pruner) -- unless it is a function call, excluded too.
      if (tokens[at + 1]?.type === '(') fail(functionRefusal(token.value));
      fail(CQL2_REFUSALS.PROPERTY_TO_PROPERTY);
    }
    return fail(CQL2_REFUSALS.NOT_A_LITERAL);
  }

  /** Which rule a function call breaks. */
  function functionRefusal(name) {
    const upper = String(name).toUpperCase();
    if (SPATIAL_FUNCTIONS.has(upper)) return CQL2_REFUSALS.SPATIAL;
    if (TEMPORAL_FUNCTIONS.has(upper)) return CQL2_REFUSALS.TEMPORAL;
    if (ARRAY_FUNCTIONS.has(upper)) return CQL2_REFUSALS.ARRAY;
    if (CASE_FUNCTIONS.has(upper)) return CQL2_REFUSALS.FUNCTION;
    return CQL2_REFUSALS.FUNCTION;
  }

  /** One property-against-literal test. */
  function comparison() {
    const token = peek();
    if (token?.type === 'string' || token?.type === 'number' || token?.type === 'TRUE' || token?.type === 'FALSE') {
      // `20 > eo:cloud_cover`: a literal on the left. Legal CQL2, refused
      // here -- see `conditions.js`: a condition row is `column op value`,
      // and flipping it silently would make the saved rule and the editable
      // rows say different things.
      fail(CQL2_REFUSALS.NOT_A_PROPERTY);
    }
    if (token?.type === 'DATE' || token?.type === 'TIMESTAMP') fail(CQL2_REFUSALS.NOT_A_PROPERTY);
    if (token?.type !== 'ident') fail(CQL2_REFUSALS.SYNTAX);
    if (tokens[at + 1]?.type === '(') fail(functionRefusal(token.value));
    const col = next().value;

    const op = peek();
    if (op?.type === 'compare') {
      next();
      return { col, op: COMPARE[op.value], value: literal() };
    }
    if (op?.type === 'IS') {
      next();
      if (peek()?.type === 'NOT') {
        next();
        expect('NULL');
        return { col, op: 'is_not_null' };
      }
      expect('NULL');
      return { col, op: 'is_null' };
    }
    if (op?.type === 'IN' || op?.type === 'LIKE' || op?.type === 'BETWEEN' || op?.type === 'NOT') {
      let negated = false;
      if (op.type === 'NOT') {
        next();
        negated = true;
        const after = peek()?.type;
        if (after !== 'IN' && after !== 'LIKE') fail(CQL2_REFUSALS.SYNTAX);
      }
      const kind = next().type;
      if (kind === 'IN') {
        expect('(');
        const values = [literal()];
        while (peek()?.type === ',') {
          next();
          values.push(literal());
        }
        expect(')');
        return { col, op: negated ? 'not_in' : 'in', values };
      }
      if (kind === 'LIKE') {
        const value = literal();
        if (typeof value !== 'string') fail(CQL2_REFUSALS.NOT_A_LITERAL);
        return { col, op: negated ? 'not_like' : 'like', value };
      }
      // BETWEEN lo AND hi. `NOT BETWEEN` is not in the extension's table and
      // is not accepted; `negated` cannot be true here.
      const low = literal();
      expect('AND');
      const high = literal();
      return { col, op: 'between', low, high };
    }
    return fail(CQL2_REFUSALS.SYNTAX);
  }

  function primary() {
    if (peek()?.type === 'NOT') {
      next();
      warnings.add('not-null-logic');
      return { op: 'not', arg: primary() };
    }
    if (peek()?.type === '(') {
      next();
      const inner = orExpr();
      expect(')');
      return inner;
    }
    return comparison();
  }

  function andExpr() {
    const args = [primary()];
    while (peek()?.type === 'AND') {
      next();
      args.push(primary());
    }
    return args.length === 1 ? args[0] : { op: 'and', args };
  }

  function orExpr() {
    const args = [andExpr()];
    while (peek()?.type === 'OR') {
      next();
      args.push(andExpr());
    }
    return args.length === 1 ? args[0] : { op: 'or', args };
  }

  const tree = orExpr();
  if (at < tokens.length) fail(CQL2_REFUSALS.TRAILING);
  return { tree, warnings: [...warnings] };
}

/**
 * `where`, ANDed, from a parse tree: a top-level `and` is flattened into the
 * array (a `FilterSpec.where` is itself ANDed), anything else is one entry.
 */
function whereOf(tree) {
  return tree.op === 'and' ? [...tree.args] : [tree];
}

// The condition `kind` a literal implies, for the editable rows below. It is
// the kind a QueryBuilderControl would have given the column, so a rule that
// round-trips through the panel compiles back to the same predicate.
function kindOf(value) {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (value instanceof Date) return 'date';
  return 'text';
}

const ROW_OPS = Object.freeze({ '=': 'eq', '!=': 'ne', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte', is_null: 'isNull', is_not_null: 'notNull' });

/**
 * The parse as CONDITION ROWS (`conditions.js`'s shape), or null when the
 * rule cannot be said as rows.
 *
 * Rows are a flat AND of one-column tests, so a rule survives the trip
 * exactly when it is one: an `or`, a `not`, an `in`, a `between` or a `like`
 * has no row form, and a rule containing one is published as `where` only.
 * This is deliberately not a partial conversion -- half a rule in the panel
 * would read as the whole rule.
 */
function rowsOf(tree) {
  const parts = tree.op === 'and' ? tree.args : [tree];
  const rows = [];
  let id = 0;
  for (const part of parts) {
    const op = ROW_OPS[part.op];
    if (!op || !part.col) return null;
    const needs = part.op !== 'is_null' && part.op !== 'is_not_null';
    if (needs && (part.value === undefined || part.value === null)) return null;
    const value = part.value instanceof Date ? part.value.toISOString() : part.value;
    rows.push({ id: --id, column: part.col, kind: needs ? kindOf(part.value) : 'text', op, value: needs ? String(value) : '' });
  }
  return rows;
}

/**
 * Parse a `mosaic:default.filter` (CQL2-Text, the extension's subset).
 *
 * Never throws: a filter this subset cannot express comes back as
 * `{ ok: false, reason, at }`, so a caller draws the collection with no
 * default filter rather than with the wrong one.
 *
 * @param {unknown} text
 * @param {{ lang?: string }} [options] `lang` is the rule's `filter-lang`.
 *   Anything but `cql2-text` (the extension's only permitted value, and its
 *   default) is refused as `CQL2_REFUSALS.UNSUPPORTED_LANG`.
 * @returns {{
 *   ok: true,
 *   where: import('./types.js').Predicate[],
 *   tree: object,
 *   conditions: object[]|null,
 *   columns: string[],
 *   warnings: string[],
 * } | { ok: false, reason: string, at: number, where: [], conditions: null, columns: [], warnings: [] }}
 */
export function parseCql2Text(text, options = {}) {
  const refuse = (reason, at = -1) => ({ ok: /** @type {false} */ (false), reason, at, where: /** @type {[]} */ ([]), conditions: null, columns: /** @type {[]} */ ([]), warnings: /** @type {[]} */ ([]) });
  const lang = options.lang;
  // Its own reason, not FUNCTION: "this rule is written in cql2-json" is a
  // different thing for a host to say -- and a different thing to fix --
  // from "this rule uses a function this subset excludes".
  if (lang !== undefined && lang !== null && String(lang).toLowerCase() !== 'cql2-text') return refuse(CQL2_REFUSALS.UNSUPPORTED_LANG);
  if (typeof text !== 'string' || !text.trim()) return refuse(CQL2_REFUSALS.EMPTY);
  let parsed;
  try {
    parsed = parseTokens(tokenize(text));
  } catch (err) {
    return refuse(/** @type {any} */ (err)?.reason ?? CQL2_REFUSALS.SYNTAX, /** @type {any} */ (err)?.at ?? -1);
  }
  const where = whereOf(parsed.tree);
  return {
    ok: /** @type {true} */ (true),
    where,
    tree: parsed.tree,
    conditions: rowsOf(parsed.tree),
    columns: columnsOfTree(parsed.tree),
    warnings: parsed.warnings,
  };
}

/** Every column a parse tree reads, once each, in the order met. */
function columnsOfTree(tree) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (node.op === 'and' || node.op === 'or') return node.args.forEach(walk);
    if (node.op === 'not') return walk(node.arg);
    if (node.col && !out.includes(node.col)) out.push(node.col);
  };
  walk(tree);
  return out;
}

const WORDS = Object.freeze({
  '=': 'is',
  '!=': 'is not',
  '<': '<',
  '<=': '<=',
  '>': '>',
  '>=': '>=',
  is_null: 'is empty',
  is_not_null: 'is not empty',
  like: 'looks like',
  not_like: 'does not look like',
});

/**
 * A predicate tree in words, for a status line or a layer subtitle -- the
 * `describeConditions` of a published rule. English only, and deliberately
 * so: a localized view builds its own text from `op` as a locale key.
 * @param {object|null|undefined} predicate
 * @returns {string}
 */
export function describePredicate(predicate) {
  if (!predicate) return '';
  const say = (v) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? `“${v}”` : String(v));
  if (predicate.op === 'and') return predicate.args.map(describePredicate).join(' and ');
  if (predicate.op === 'or') return predicate.args.map(describePredicate).join(' or ');
  if (predicate.op === 'not') return `not (${describePredicate(predicate.arg)})`;
  if (predicate.op === 'in' || predicate.op === 'not_in') {
    return `${predicate.col} is ${predicate.op === 'in' ? 'one of' : 'none of'} ${predicate.values.map(say).join(', ')}`;
  }
  if (predicate.op === 'between') return `${predicate.col} is ${say(predicate.low)} to ${say(predicate.high)}`;
  const word = WORDS[predicate.op] ?? predicate.op;
  if (predicate.op === 'is_null' || predicate.op === 'is_not_null') return `${predicate.col} ${word}`;
  return `${predicate.col} ${word} ${say(predicate.value)}`;
}

/** A `where[]` in words, ANDed. */
export function describeWhere(where) {
  return (where ?? []).map(describePredicate).filter(Boolean).join(' and ');
}
