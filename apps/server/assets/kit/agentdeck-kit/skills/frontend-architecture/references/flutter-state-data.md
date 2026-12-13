# Module: Flutter state, data, navigation

## State: view models

- State library = Riverpod, or the project's own (the binding names it). **View model = a notifier
  class `<X>Controller`** extending `Notifier` / `AsyncNotifier` / `StreamNotifier`. A Flutter
  `ChangeNotifier` / `ValueNotifier` subclass gets the same `Controller` name (cf. `ScrollController`).
- Providers are top-level `final <x>Provider`. A `_provider.dart` stays ≤100 lines; a bigger one is a
  controller in disguise.
- **No singletons, no static mutable state.** Session-bound state lives under a scope that logout or a
  401 disposes.
- **Side effects run in controller methods, never in `build`.** `build` reads state, returns widgets.
- Rebuild discipline: `ref.watch(p.select(...))`, `const` widgets, `AsyncValue` rendered as loading /
  error-with-retry / data.
- Ephemeral UI state (animation, scroll, text input, expansion) stays in a `StatefulWidget`'s `State`
  or a UI-local controller; app and server state never does.

## Data

- **One endpoint = one api method.** DTOs are written from the backend contract, which outranks client
  types.
- **Repositories return domain models and throw one typed exception** carrying a failure enum; the view
  model maps it to an error state with retry. Abstract repository + backend implementation is enough to
  swap fakes for tests and mocks for dev.
- **Mocks are provider overrides living in `dev/`**, applied only in a dev build behind a debug switch.
  A production build holds zero mock code, enforced by an arch test.
- Server state replaces local state, even when empty; local caches are secondary.
- Domain models immutable: `final` fields, `const` constructors, value equality. freezed optional.
- **Generated files are committed and checked for staleness in CI**; regenerate, never hand-edit.

## Navigation

- **go_router, one route table** in the composition root, typed route constants. Features navigate by
  route constants or ids exposed through core, never by importing another feature's page.
- Sheets, dialogs and drawers a user reaches by back or a deep link are routes.
- **System back works everywhere** (iOS swipe-back, Android predictive back); one back-path test per
  new route.
- Auth and onboarding gates are `redirect`s, not imperative pushes inside `build`.

## Red flags

- `static` fields holding a user's data.
- `ref.read(...).fetch()` inside `build`.
- A repository returning a DTO.
- `catch (e) { return []; }` — a failure turned into an empty list.
- A mock reachable without the dev switch.
- `Navigator.push(MaterialPageRoute(...))` inside a feature; a sheet that survives back; route strings
  typed inline at call sites.
