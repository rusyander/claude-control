// The severity scale every review brief carries (deep-review SKILL §6). Lanes and provers got only the
// marker list and rated by impact alone, so text ≠ code came out 🟡 where human reviewers block on it.
// One line, shared by review-plan and review-merge.
export const SEV_SCALE =
  'Severity (SKILL §6): 🔴 = data loss, security, a broken contract, a break the user sees — and text ≠ code: the MR description, docs, README, help or a schema the code contradicts, a false factual claim in the description, a red check, test or pipeline. 🟡 fix before merge · 🟢 nit · ❓ one author line closes it. The author knowing, explaining or deferring it never lowers it.';
