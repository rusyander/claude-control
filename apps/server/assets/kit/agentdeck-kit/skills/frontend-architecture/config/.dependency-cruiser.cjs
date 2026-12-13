// Reference dependency-cruiser of the frontend doctrine — the ONE gate for FSD layer direction, the
// public-API barrel and cycles. oxlint has no resolver-backed boundary rule, so none of this lives there.
// Install: dependency-cruiser + typescript 5.9 (the library it parses with; TS 7 ships no API).
// Run: depcruise src --config .dependency-cruiser.cjs
// Aliases resolve through tsconfig.depcruise.json (shipped as tsconfig.depcruise.json.txt — copy
// without `.txt`): without options.tsConfig an `@shared/…` import stays unresolved and every rule
// silently skips it. Prove the gate reads the project before trusting a green run: plant one
// violation (lint-enforcement.md).
/* global module -- CommonJS config read by dependency-cruiser */
module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'no-orphans',
      severity: 'warn',
      from: { orphan: true, pathNot: '\\.(d\\.ts|d\\.mts|test\\.tsx?|stories\\.tsx)$' },
      to: {},
    },
    // Cross-feature forbidden: one feature never pulls another (features/auth is the licensed
    // exception, structure.md; `Auth` once the folder follows the PascalCase rule).
    {
      name: 'no-cross-feature',
      severity: 'error',
      from: { path: '^src/features/([^/]+)/' },
      to: { path: '^src/features/(?!$1)([^/]+)/', pathNot: '^src/features/[Aa]uth/' },
    },
    // Cross-entity forbidden: an entity reaches only itself and shared.
    {
      name: 'no-cross-entity',
      severity: 'error',
      from: { path: '^src/entities/([^/]+)/' },
      to: { path: '^src/entities/(?!$1)([^/]+)/' },
    },
    // Layers downward only: app → pages → widgets → features → entities → shared.
    {
      name: 'pages-downward-only',
      severity: 'error',
      from: { path: '^src/pages/' },
      to: { path: '^src/app/' },
    },
    {
      name: 'widgets-downward-only',
      severity: 'error',
      from: { path: '^src/widgets/' },
      to: { path: '^src/(pages|app)/' },
    },
    {
      name: 'features-downward-only',
      severity: 'error',
      from: { path: '^src/features/' },
      to: { path: '^src/(widgets|pages|app)/' },
    },
    {
      name: 'entities-downward-only',
      severity: 'error',
      from: { path: '^src/entities/' },
      to: { path: '^src/(features|widgets|pages|app)/' },
    },
    // shared pulls nothing above itself
    {
      name: 'shared-is-leaf',
      severity: 'error',
      from: { path: '^src/shared/' },
      to: { path: '^src/(entities|features|widgets|pages|app)/' },
    },
    // From the upper layers (app, pages, widgets) into a slice: only through its index, never into
    // its segments.
    {
      name: 'through-barrel-outer',
      severity: 'error',
      from: { path: '^src/(?:app|pages|widgets)/' },
      to: {
        path: '^src/(?:entities|features|widgets)/[^/]+/[^/]+/.+',
        pathNot: 'index\\.(ts|tsx)$',
      },
    },
    // Between slices: a FOREIGN slice only through its index; a slice's own segments (same $1) are
    // its inner workings — a component pulling its own ui/… or model/… is the norm, not a violation.
    {
      name: 'through-barrel-cross-slice',
      severity: 'error',
      from: { path: '^src/(?:entities|features|widgets)/([^/]+)/' },
      to: {
        path: '^src/(?:entities|features|widgets)/([^/]+)/[^/]+/.+',
        pathNot: ['index\\.(ts|tsx)$', '^src/(?:entities|features|widgets)/$1/'],
      },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
  },
};
