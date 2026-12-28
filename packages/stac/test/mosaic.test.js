// The stac-mosaic extension, read off a collection, and its
// default-selection rule evaluated into the one predicate model.
//
// The examples below are the extension's own three (its README §"The three
// worked examples"), reduced to the fields this reader looks at.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mosaicProfile, resolveSelection, compareSlices, sortSlices, latestSlice, seriesOf, LATEST } from '../src/mosaic.js';
import { evaluateWhere } from '@cngeo/extract-core';

/** NAIP: one collection, a declared slice property. */
const naip = {
  type: 'Collection',
  id: 'naip',
  'mosaic:assets': ['image'],
  'mosaic:slice_property': 'naip:year',
  'mosaic:slice_type': 'integer',
  'mosaic:overlap': false,
  'mosaic:default': { sortby: [{ field: 'naip:year', direction: 'desc' }] },
  summaries: { 'naip:year': [2023, 2021, 2025, 2022] },
};

/** FTW: collections as slices of a series. */
const ftw2024 = {
  type: 'Collection',
  id: 'ftw-raster-2024',
  'mosaic:assets': ['data'],
  'mosaic:series': 'ftw-global-field-boundary-probability',
  'mosaic:slice': 2024,
  'mosaic:slice_type': 'integer',
  'mosaic:overlap': false,
};

/** Sentinel-2: a predicate and an order, and no mosaic at all. */
const s2 = {
  type: 'Collection',
  id: 'sentinel-2-c1-l2a',
  'mosaic:assets': ['visual'],
  'mosaic:overlap': true,
  'mosaic:default': {
    filter: 'eo:cloud_cover IS NOT NULL AND eo:cloud_cover < 20',
    sortby: [{ field: 'datetime', direction: 'desc' }],
  },
};

test('a collection that declares nothing gets the extension\'s own defaults', () => {
  // Three of the five catalogs in the plan's §2 table declare nothing today,
  // so this is the common case and must not be a special case.
  const profile = mosaicProfile({ type: 'Collection', id: 'plain' });
  assert.equal(profile.declared, false);
  assert.deepEqual(profile.assets, []);
  assert.equal(profile.asset, null);
  assert.equal(profile.sliceProperty, null);
  // "The default is `true` because it is the conservative reading."
  assert.equal(profile.overlap, true);
  assert.equal(profile.default, null);
  assert.deepEqual(profile.slices, []);
  // And it never throws on a document of the wrong shape.
  assert.equal(mosaicProfile(null).declared, false);
  assert.equal(mosaicProfile({ id: 'x', 'mosaic:assets': 'not a list', 'mosaic:overlap': 'yes' }).overlap, true);
});

test('NAIP: slice property, slice values ordered from summaries, overlap false', () => {
  const profile = mosaicProfile(naip);
  assert.equal(profile.declared, true);
  assert.equal(profile.asset, 'image');
  assert.equal(profile.sliceProperty, 'naip:year');
  assert.equal(profile.sliceType, 'integer');
  assert.equal(profile.overlap, false);
  // Ordered by the slice type, not by the order the publisher happened to list.
  assert.deepEqual(profile.slices, [2021, 2022, 2023, 2025]);
});

test('FTW: a collection that IS a slice knows which one, and its series', () => {
  const profile = mosaicProfile(ftw2024);
  assert.equal(profile.slice, 2024);
  assert.equal(profile.series, 'ftw-global-field-boundary-probability');
  assert.equal(profile.sliceProperty, null);
  assert.equal(profile.asset, 'data');
});

test('mosaic:assets is a preference order, and a key the collection does not offer is ignored', () => {
  const two = { ...naip, 'mosaic:assets': ['image', 'nir'] };
  assert.equal(mosaicProfile(two).asset, 'image');
  assert.equal(mosaicProfile(two, { asset: 'nir' }).asset, 'nir');
  // A key that names no pixels is not drawn just because a caller asked.
  assert.equal(mosaicProfile(two, { asset: 'nonsense' }).asset, 'image');
});

test('slice values order by their declared type, and "latest" is the greatest', () => {
  assert.deepEqual(sortSlices([2025, 2021, 2023], 'integer'), [2021, 2023, 2025]);
  assert.deepEqual(sortSlices(['2024-07-01', '2023-01-01'], 'date'), ['2023-01-01', '2024-07-01']);
  assert.deepEqual(sortSlices(['b', 'a', 'C'], 'string'), ['C', 'a', 'b']);
  assert.equal(latestSlice([2021, 2025, 2023], 'integer'), 2025);
  assert.equal(latestSlice(['2023-01-01', '2024-07-01'], 'date'), '2024-07-01');
  assert.equal(latestSlice([], 'integer'), null);
  // A value that is not a date at all sorts last in either direction, so one
  // malformed slice cannot become "latest".
  assert.equal(latestSlice(['2024-07-01', 'whenever'], 'date'), 'whenever');
  assert.equal(compareSlices('2024-07-01', 'whenever', 'date') < 0, true);
});

test('Sentinel-2: the published filter becomes where[] AND editable rows', () => {
  const selection = resolveSelection(mosaicProfile(s2));
  assert.deepEqual(selection.where, [
    { col: 'eo:cloud_cover', op: 'is_not_null' },
    { col: 'eo:cloud_cover', op: '<', value: 20 },
  ]);
  assert.deepEqual(selection.sort, { by: 'datetime', order: 'desc' });
  assert.equal(selection.slice, null); // no slice: the selection spans them
  assert.equal(selection.refused, null);
  // The rows a query panel can open on.
  assert.deepEqual(selection.conditions.map((c) => `${c.column} ${c.op} ${c.value}`), ['eo:cloud_cover notNull ', 'eo:cloud_cover lt 20']);
  // And they select the rows the rule says.
  assert.equal(evaluateWhere(selection.where, { 'eo:cloud_cover': 3 }), true);
  assert.equal(evaluateWhere(selection.where, { 'eo:cloud_cover': 30 }), false);
  assert.equal(evaluateWhere(selection.where, { 'eo:cloud_cover': null }), false);
});

test('"latest" resolves against the slices that exist, not against the string', () => {
  const profile = mosaicProfile({ ...naip, 'mosaic:default': { slice: LATEST } });
  assert.equal(resolveSelection(profile).slice, 2025);
  // The mirror is normative; `summaries` is a hint. A caller with the real
  // values passes them, and they win.
  assert.equal(resolveSelection(profile, { slices: [2021, 2022] }).slice, 2022);
  // A collection that is itself a slice resolves "latest" to its own.
  assert.equal(resolveSelection(mosaicProfile({ ...ftw2024, 'mosaic:default': { slice: LATEST } })).slice, 2024);
});

test('a chosen slice narrows the mirror only where a property partitions it', () => {
  // For NAIP the switcher changes a predicate...
  const sliced = resolveSelection(mosaicProfile(naip), { slice: 2024 });
  assert.deepEqual(sliced.where, [{ col: 'naip:year', op: '=', value: 2024 }]);
  // ...and for FTW it changes the COLLECTION, so there is nothing to add here.
  assert.deepEqual(resolveSelection(mosaicProfile(ftw2024), { slice: 2023 }).where, []);
});

test('a published filter the subset cannot express is refused, and nothing is ANDed in', () => {
  const profile = mosaicProfile({ ...s2, 'mosaic:default': { filter: 'S_INTERSECTS(geometry, POINT(0 0))' } });
  const selection = resolveSelection(profile);
  assert.equal(selection.refused, 'spatial');
  assert.deepEqual(selection.where, []);
  assert.match(selection.description, /not usable/);
  // A filter-lang the extension does not permit is refused the same way.
  assert.equal(resolveSelection(mosaicProfile({ ...s2, 'mosaic:default': { filter: 'a = 1', 'filter-lang': 'cql2-json' } })).refused !== null, true);
});

test('a sortby field keeps one spelling: no properties. prefix', () => {
  // "the same name has to work as a CQL2 property reference, as a column name
  // in the item mirror, and in `sortby`".
  const profile = mosaicProfile({ ...s2, 'mosaic:default': { sortby: [{ field: 'properties.datetime', direction: 'desc' }] } });
  assert.deepEqual(profile.default.sortby, [{ field: 'datetime', direction: 'desc' }]);
  // And an unknown direction is `asc`, the extension's default.
  assert.equal(mosaicProfile({ ...s2, 'mosaic:default': { sortby: [{ field: 'a', direction: 'sideways' }] } }).default.sortby[0].direction, 'asc');
});

test('a Default Selection Object with none of the four says nothing', () => {
  assert.equal(mosaicProfile({ ...s2, 'mosaic:default': {} }).default, null);
  assert.equal(mosaicProfile({ ...s2, 'mosaic:default': 'latest' }).default, null);
});

test('the selection reads as a sentence', () => {
  assert.equal(resolveSelection(mosaicProfile(s2)).description, 'eo:cloud_cover is not empty and eo:cloud_cover < 20, latest by datetime');
  assert.equal(resolveSelection(mosaicProfile(naip), { slice: 2024 }).description, 'naip:year 2024, latest by naip:year');
});

test('a series root offers its children and their slice values, ordered', () => {
  const root = {
    type: 'Catalog',
    id: 'ftw-raster',
    'mosaic:series': 'ftw-global-field-boundary-probability',
    'mosaic:slice_type': 'integer',
    links: [
      { rel: 'child', href: './2025/collection.json', title: '2025' },
      { rel: 'child', href: './2024/collection.json', title: '2024' },
      { rel: 'self', href: './catalog.json' },
    ],
  };
  const series = seriesOf(root, { children: [ftw2024, { ...ftw2024, id: 'ftw-raster-2023', 'mosaic:slice': 2023 }] });
  assert.equal(series.series, 'ftw-global-field-boundary-probability');
  assert.equal(series.sliceType, 'integer');
  assert.deepEqual(series.links.map((l) => l.href), ['./2025/collection.json', './2024/collection.json']);
  assert.deepEqual(series.slices, [{ slice: 2023, id: 'ftw-raster-2023' }, { slice: 2024, id: 'ftw-raster-2024' }]);
  assert.deepEqual(seriesOf(null).links, []);
});
