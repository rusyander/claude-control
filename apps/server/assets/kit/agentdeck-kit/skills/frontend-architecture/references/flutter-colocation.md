# Module: Flutter co-location — one folder per widget unit (NON-NEGOTIABLE)

Same reason as `colocation.md`: a flat folder of 40 Dart files hides which file belongs to which
widget, makes every move a manual search and keeps dead satellites alive.

## The rule

A **unit** = a file whose public type is a widget (extends a framework widget base, or a project base
class that does).

    <stem>/
      <stem>.dart              the widget (page / sheet / view / DS component)
      <stem>_model.dart        props bundle, UI-local view data
      <stem>_constants.dart
      <stem>_utils.dart        formatters, pure helpers
      <stem>_painter.dart      CustomPainter / clipper
      <stem>_provider.dart     UI-local provider, reads no data/
      <sub>/<sub>.dart         private sub-unit, folded the same way

- **Fold at ≥2.** A directory holding two or more units gives each its own folder; a lone unit may
  stay flat.
- **Private by default.** Only `<stem>/<stem>.dart` is imported from outside the folder (tests, `dev/`
  and barrels exempt).
- **Shared satellites sit at the nearest common folder of their importers** — never buried in one
  unit's folder, never left above the single unit that uses them.
- **No barrel inside a unit folder.** The parent imports `…/<stem>/<stem>.dart`.
- **Non-UI layers are not foldered per file.** `state/`, `data/`, `domain/` group by topic
  (`state/cart/`, `domain/ticket/`), one type per file.
- **≤20 hand-written `.dart` files per directory**; above that, group by topic. Generated files exempt.
- **Tests** mirror the `lib/src/` path under `test/` once adopted. Goldens sit beside their test, so a
  test move moves its goldens; a migration may postpone test moves and records that.

## Red flags

- Two widgets' satellites interleaved alphabetically in one directory.
- A `_constants.dart` one level above the only widget that reads it.
- A widget importing a sibling unit's private satellite.
- A directory of 60 views named `<feature>_<thing>_view.dart`.
