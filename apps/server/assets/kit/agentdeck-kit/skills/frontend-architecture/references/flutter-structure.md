# Module: Flutter structure — packages, module skeleton, layers, names

Applies to Flutter apps past a handful of screens. A small app may stay one package but keeps the same
layer folders. Why the shape → `adr.md` ADR-008.

## Packages

- **Feature-first pub workspace.** Root `pubspec.yaml` lists `workspace:` members, each sets
  `resolution: workspace`. Layering: `<ds>` ← `<core>` ← `feature_*` ← app.
- **A feature never imports another feature.** Shared code goes down into core or the design system;
  cross-feature UI goes through app-level slots/registries; navigation through the app's route table.
- **Barrels are the only door.** `lib/<pkg>.dart` = public API, `lib/src/**` = private. Optional
  `lib/dev.dart` (dev mocks, imported only by the app's dev-override list) and `lib/testing.dart`
  (fakes for tests, never imported from `lib/`).
- **Never import `package:<other>/src/…`**, tests included. An arch test enforces it: very_good_analysis
  left 63 such imports unflagged inside one pub workspace.

## Module skeleton

A module root (a feature package's `lib/src/`, an app `lib/features/<x>/`, a core `lib/src/<topic>/`)
holds only these folders:

| Folder               | Holds                                                           | docs.flutter.dev/app-architecture term |
| -------------------- | --------------------------------------------------------------- | -------------------------------------- |
| `ui/`                | pages, sheets, views, their private widgets                     | View                                   |
| `state/`             | view models: notifier classes `<X>Controller` + their providers | ViewModel                              |
| `data/api/`          | one REST service per backend area, one method per endpoint      | Service                                |
| `data/dto/`          | wire models, from the backend contract                          | API model                              |
| `data/repositories/` | API → domain, one typed exception                               | Repository                             |
| `data/sources/`      | non-REST seams: platform plugins, local store                   | Service                                |
| `domain/`            | immutable models, pure helpers                                  | Domain model (use-cases optional)      |
| `dev/`               | mocks and dev-only screens, reached only through `dev.dart`     | —                                      |

- A project may add **port layers** with a fixed place in the direction (e.g. a chat-protocol layer
  between `ui` and `state`); its binding names them.
- **Topic subfolders go inside a layer** (`domain/ticket/`, `state/cart/`), never beside the layers.
- App package: `lib/main.dart`, `lib/app/` (composition root: bootstrap, router, DI overrides, shell —
  no layer skeleton, every naming/colocation/size rule still applies), `lib/features/<x>/` (skeleton
  above), `lib/dev/` (debug screens, DS gallery).
- Project root keeps only tool-bound entries (`android ios lib packages test integration_test
  test_driver tool assets env docs` + config files). Never a root folder no tool reads.

## Layer direction

`ui → (port layers) → state → data → domain`. A layer imports only layers to its right, with one
exception: **`ui` never imports `data`** — a view reading a repository skips the view model, so
loading, error and retry diverge per screen.

- `domain` is pure Dart: `package:meta`, `package:collection`, `package:flutter/foundation.dart` at
  most; NEVER widgets, material, painting, the design system or the state library.
- `data` never imports `state` or `ui`. `dev/` may import anything; only `dev.dart` imports `dev/`.

## Names

- File stem = its one public type in `snake_case`, optionally plus a role suffix (`ShopOrderPage` →
  `shop_order_page.dart`; `CartLine` + `_model` → `cart_line_model.dart`). A file with no public type
  ends `_constants`, `_utils`, `_provider` or `_overrides` (a provider-override list).
- **The role decides the folder:**

| Suffix (type suffix)                             | Folder                                                 |
| ------------------------------------------------ | ------------------------------------------------------ |
| `_page` `_sheet` `_view` (`Page` `Sheet` `View`) | `ui/`                                                  |
| `_controller` (`Controller`)                     | `state/`, or a UI unit folder when UI-local            |
| `_provider`                                      | `state/`, or a UI unit folder when it reads no `data/` |
| `_api` `_dto` `_repository`                      | `data/api/` `data/dto/` `data/repositories/`           |
| `_model` `_constants` `_utils`                   | any layer, next to their users                         |

- Design-system components carry the kit prefix (`<Prefix>Button`), no Page/Sheet/View suffix.
- Fix a name mismatch by renaming the FILE (touches import lines only); rename a type only where a
  suffix rule demands it (touches every caller).

## Red flags

- `package:<other>/src/` anywhere, tests included.
- `widgets/`, `screens/`, `providers/`, `models/` beside the layers — type-first inside feature-first.
- A page calling `ref.watch(<x>RepositoryProvider)`.
- A domain model importing `material.dart` for a `Color`.
- `misc/`, `common/`, `helpers/` buckets.
