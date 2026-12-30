---
status: complete
priority: p3
issue_id: "057"
tags: [code-review, maplibre, iceberg]
dependencies: []
---

# maplibre iceberg renderer: cancel() and remove() duplicated their teardown

## Problem Statement

`remove()` and `cancel()` repeated the same five teardown lines, and `remove()` added two more (`listeners.clear()`, `removePlan`). Two copies of a teardown is how one of them comes to miss a step.

## Findings

- `cancel()` is called by the manager only for a layer removed while it is still loading (`_safeCancel`), and the manager then calls `remove()` on the same renderer once the abandoned add settles (`_discard` -> `_safeRemove`). So a cancelled add's listeners are always cleared eventually.

## Proposed Solutions

**Taken:** One `teardown()` function; `cancel` IS `teardown`, and `remove()` is `teardown()` plus `listeners.clear()` and `removePlan`. `teardown()` also nulls `timer`, `reading` and the new `opening` promise.

Listeners are deliberately NOT cleared by `cancel()`: a cancelled add is still listed by the panel until the add settles, its session may still be subscribed, and `remove()` — which always follows — is where they go.

**Alternative:** Clear listeners in `cancel()` too — rejected for the reason above; it would silence a panel that is still showing the layer.

## Recommended Action

Keep the single teardown.

## Acceptance Criteria

- [x] `cancel()` and `remove()` share one implementation
- [x] A cancelled add still ends with its listeners cleared (through `remove()`)
- [x] Existing mid-read removal tests still pass

## Work Log

### 2026-12-30 - PR #24 review fixes

Extracted `teardown()`; `cancel: teardown`, `remove()` calls it and adds its own two steps.

## Resources

- PR #24 ([pull/24](https://github.com/cholmes/cng-map-widgets/pull/24))
