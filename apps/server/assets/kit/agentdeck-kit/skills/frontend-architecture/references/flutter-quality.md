# Module: Flutter file size, file shape, hygiene

| File kind                                                            | Budget (lines) | Signal when over                      |
| -------------------------------------------------------------------- | -------------- | ------------------------------------- |
| Widget file (unit)                                                   | 300            | sub-views want their own units        |
| `_provider.dart`                                                     | 100            | a controller hides in provider bodies |
| Any other hand-written lib file (controller, repository, api, utils) | 400            | several reasons to change             |
| Tests, generated files, spec fixtures                                | exempt         | long fixtures → data files            |

Read each budget as "rule · signal · when not": moving a long table of design-spec values into a data
file is not a split that serves readability — the binding exempts it.

- **One public type, or one sealed family, per file.** A widget file is widgets-only: models, enums,
  constants, formatters, providers and extensions go to satellites (`flutter-colocation.md`).
- Sub-widgets are classes, not `_buildX()` methods: classes get `const`, their own rebuild scope and a
  name in the widget inspector.
- Performance floor — no dropped frames on scroll, sheet drag or transition in profile mode:
  `RepaintBoundary` around animated islands; images decoded at layout size (`cacheWidth`); lazy slivers
  for feeds; motion tokens honour reduce-motion.
- Formatting: `dart format` at the project's page width, set once in `analysis_options.yaml`
  (`formatter: page_width`).
