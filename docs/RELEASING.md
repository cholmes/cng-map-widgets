# Releasing

All thirteen `@cngeo/*` packages version in lockstep. There is no
independent versioning and no changesets tool: a release is a version bump
commit, a merge, a tag, and one `workflow_dispatch`.

[`release.yml`](../.github/workflows/release.yml) does the publishing. It is
dispatch-only — nothing publishes on a push or a tag.

## 1. Bump the version

Everything below has to move together, or a published package resolves a
dependency version that is not on the registry.

- Every `packages/*/package.json`: its own `version`, and every `@cngeo/*`
  entry under `dependencies` (they are pinned exact, not ranged).
- Every `packages/*/src/index.js` `VERSION` constant, plus the one in
  `packages/geocoder-core/src/geocoder.js`.
- The pinned CDN URLs in `README.md`, `AGENTS.md`, `developers.html` and
  `llms.txt`.
- The version assertions in `docs/verify-snippets.mjs`,
  `packages/stac/test/version.test.js` and
  `packages/timeline/test/version.test.js`.
- The CDN examples in `packages/spec/README.md` and
  `packages/upload-core/README.md`.
- `package-lock.json` — run `npm install` after editing the manifests rather
  than hand-editing it.

Leave historical mentions alone. A line like "until 0.5.0 this package was
…" in `packages/geocoder-core/src/address.js`, the "since 0.5.0-dev" note in
`AGENTS.md`, and anything under `docs/design/`, `spec-draft/` or `todos/`
are records of when something happened, not statements about the current
version.

To find anything missed, grep for the *previous* version across tracked
files. A hit outside the list above is either a historical mention or a spot
this document should name.

## 2. Check it locally before opening the PR

```sh
node --test packages/spec/test/release-order.test.js   # publish order vs. the dep graph
npm run check:deck                                     # committed deck.gl bundle vs. a fresh build
npm test                                               # the whole suite, ~2,700 tests
npm run verify:docs                                    # every doc snippet, against live catalogs
```

`verify:docs` reads from live hosts, so it fails for reasons that have
nothing to do with the release. Read its tail before believing it:

- **It can exit 0 after dying.** A DNS failure (`getaddrinfo ENOTFOUND
  data.source.coop`) has produced a 14-line run that exited 0. A real pass
  prints a count — `85/85 snippet groups verified`. If you do not see the
  count, it did not run, whatever the exit status says. Treat a short run as
  a failure and re-run it.
- A failure that reproduces on a worktree at the previous release's commit
  is pre-existing and not yours to fix in the release PR. Check before you
  start debugging:
  ```sh
  git worktree add ../cng-base <previous-release-sha>
  (cd ../cng-base && npm ci && npm run verify:docs)
  ```

Open the version bump as its own PR. Stage explicit paths — `git add -A` in
this repo has swept worktree gitlinks, `__pycache__` and stray notes into
release commits.

## 3. Publish

Merge the PR, then, on the merge commit:

```sh
git tag -a v0.6.0 -m 'v0.6.0' <merge-sha> && git push origin v0.6.0
gh workflow run release.yml --ref main -f dry-run=true     # packs all 13, publishes none
# watch it go green, then:
gh workflow run release.yml --ref main
```

The real run repeats every gate from step 2 on a clean runner before it
publishes anything, then walks the packages in dependency order: `spec`
first, `extract-core` before `stac`, `timeline` before `maplibre`.
`packages/spec/test/release-order.test.js` is what keeps that list honest —
it reads the order out of the workflow and fails if a package is missing or
comes before something it depends on.

**A partial failure is safe to re-run.** The publish step skips any version
already on the registry, so a second dispatch picks up where the first
stopped. Releases here routinely take more than one run.

Afterwards the run prints what the registry holds for all thirteen. Check
that list rather than assuming.

## Trusted publishing (OIDC)

There is no npm token anywhere in this repo. The runner proves its identity
to npm with a short-lived GitHub OIDC token, which npm exchanges for a
publish credential. The `id-token: write` permission in the workflow is what
allows that; without it the publish fails as unauthorized.

**For an ordinary release you do nothing here.** A trusted publisher is
configured once per package and then persists; all 13 packages have one
attached today. (`packages/spec/test/release-order.test.js` reads that
number out of this file and fails if it drifts from the number of packages,
so keep it a digit.) The two-day expiry npm
documents applies only to a configuration that has *never* published —
once a package has gone up that way, the relationship stays.

To confirm the publishers are live without a browser, read the provenance
off the registry:

```sh
curl -s https://registry.npmjs.org/@cngeo%2Fspec \
  | node -p "Object.keys(JSON.parse(require('fs').readFileSync(0)).versions).at(-1)"
curl -s https://registry.npmjs.org/@cngeo%2Fspec | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);
for(const[v,m]of Object.entries(j.versions))
  console.log(v, m.dist.attestations?"provenance":"NONE")})'
```

npm attaches a SLSA provenance attestation only to a publish that came from
CI proving an OIDC identity. Provenance on the last release means the
publisher is attached and working. `npm trust list <pkg>` reports the same
thing authoritatively, but needs a fresh 2FA round-trip per package —
thirteen browser trips to learn what the provenance already shows.

### Adding a package

A brand-new package is the one case that needs manual work, and npm cannot
attach a trusted publisher to a package that does not exist yet. Either:

- Publish a placeholder by hand first — `@cngeo/spec` has a `0.0.0-stage` on
  the registry from exactly this — attach its publisher at
  `npmjs.com → Packages → <package> → Settings → Trusted publishing`
  (user `cholmes`, repository `cng-map-widgets`, workflow filename
  `release.yml`, environment empty — every field case-sensitive, and the
  filename is the bare name, not a path), then let the workflow publish all
  thirteen in order; or
- Let the workflow stop at the new package, publish that one by hand with a
  short-lived granular token, attach its publisher, and dispatch again.

Do **not** publish a new package by hand *before* the workflow runs. It
would sit on npm as `latest` naming versions of its `@cngeo/*` dependencies
that do not exist yet — uninstallable — until the workflow cleared gates
that read live data from several hosts.

## Known gaps

- `release.yml` runs `check:deck` but not `check:icebird`.
- `npm run check:types` reports hundreds of pre-existing `tsc` errors. Only
  "dangling type reference" counts as a release signal; the rest are noise.
