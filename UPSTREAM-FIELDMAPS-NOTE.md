# Notes on fieldmaps/subnational and fieldmaps/international

I've spent the last while kicking the tires on `source.coop/fieldmaps/subnational`
and `source.coop/fieldmaps/international` as a backing data source for a
browser-based place-name geocoder — the kind of thing that reads parquet over
plain HTTP range requests, no server, no build step. Good news first: the data
held up well. A few things stood out enough that I wanted to flag them rather
than just quietly fork around them.

## What's already great

The GeoParquet 2.0 setup with native `GeometryType` logical types and embedded
PROJJSON is exactly right, and you're already ahead of most publishers on
spatial pruning: every row group carries real GeospatialStatistics, and the
`geo_bbox` values are tight — I checked ADM2 row group 1 and got
`-75.75,-54.75` to `-68.35,-48.59`, not some loose file-level box. That means a
consumer can prune row groups with zero covering column and zero extra reads.
I also want to call out the schema design specifically: denormalizing
`adm0_name`/`adm1_name`/`adm2_name` plus the pcodes, `iso3`, `area_sqkm`,
`src_lic`/`src_url`, validity dates, and up to four name variants onto every
row is a genuinely better shape for building a gazetteer than geoBoundaries
CGAZ, which forces a join just to get a country name on an ADM2 feature. And
the attribute columns are proportionally tiny — about 16.5 MB across ADM1-4
versus 5.2 GB of geometry — so none of this richness costs much. The spatial
sort (vs. sort-by-name) is clearly the right call for your use case too; not
asking you to touch that.

## Three things worth considering

**1. A simplified/generalized polygon parquet per level.** This is the one
that would help the most people. You're already computing simplified
geometry for the PMTiles asset, so exposing that as a parquet file alongside
the full-resolution one should be close to free on your end — and it would
save every consumer from pulling down (and then re-simplifying) a gigabyte-
plus file just to draw a country or state outline. Right now the only assets
per level are the full parquet, PMTiles, a style JSON, and a thumbnail; there's
no generalized vector file in between.

**2. Surface the license mix in STAC metadata, not just the flat collection
license.** `subnational/global` and `subnational/iso3` are tagged ODbL-1.0 at
the collection level, which looks like it comes from the humanitarian ADM0
clip rather than from the underlying sources. Per-row `src_lic` on ADM2 tells
a very different story: ~40% CC-BY-3.0-IGO, ~28% EuroGeographics (which is
non-commercial/internal-use-only), the rest a long tail. A consumer has no way
to know that without scanning the file row by row. A `summaries` block with
the license breakdown, or license-partitioned outputs, would let people make
an informed call before downloading rather than after. (Worth noting
separately: `subnational/source` already does this right — it carries the
upstream per-country license straight through, e.g. Kenya and Afghanistan as
CC-BY-3.0-IGO.)

**3. Fix the `geoboundaries` subset's STAC license field.** In
`subnational/geoboundaries/*` the STAC `license` reads "other" and links to
the geoBoundaries API instead of stating CC-BY, even though geoBoundaries
itself is CC-BY. Smallest of the three, but it currently makes data that's
genuinely fine to use look like it isn't.

## A fourth thing, if you're interested

Separately from the three above: I've been writing down the contract my
geocoder reads, because right now it is defined by one JavaScript file and
nothing else — no schema, no conformance test, no way to write a second client
without reading my source. The proposal is to publish it as a pair of STAC
extensions instead:

https://github.com/cholmes/cng-map-widgets/issues/1

The split is deliberate. **`gazetteer`** says "you can search this catalog by
name" — one sorted names parquet, its column contract, and the normalization
guarantee. **`gazetteer-boundaries`** says "and you can get the polygon" — the
per-level files and their join columns.

The reason I mention it here is that **you could implement the first one
today, and it would cost you very little.** Every column it wants already
exists in your files: `adm2_name`, `adm0_name`, `area_sqkm`, `iso3`,
`src_lic`, and the `lang` variants. Because you denormalize parent and country
names onto every row, there is no join to do. And as above, the non-geometry
columns are ~16.5 MB against ~5.2 GB — so building a names index is a sort and
a write, not a reprocessing job. You already publish `table:columns` and use
asset `roles`, which is most of the metadata work done.

`gazetteer-boundaries` is the one that wants ask #1, since declaring a
`display` variant means having a simplified file to point at. So the two line
up with "what you could do now" and "what I'm asking for."

There is a worked example of exactly what adoption would look like for your
catalog here — row counts and column names are real, the index asset is
hypothetical:

https://github.com/cholmes/cng-map-widgets/blob/main/spec-draft/examples/fieldmaps-index-only-collection.json

No obligation at all, and the extensions aren't finalised — if the shape is
wrong for a real publisher I would much rather hear it before it's frozen than
after. Comments on the issue very welcome.

One more thing I'm *not* asking for: a covering bbox column. The native
per-row-group GeospatialStatistics already do that job better than a column
would.

Happy to talk through any of this or help test — mostly just wanted to get it
in front of you while it was fresh. The multilingual name coverage is thinner
than the rest of the schema (about 6,200 of 51,800 ADM2 rows have an alternate
name, across 26 languages) but that's a modest gap, not a complaint — the
bones here are solid.
