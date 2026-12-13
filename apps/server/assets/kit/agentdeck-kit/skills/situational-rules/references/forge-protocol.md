# Forge and tracker protocol — a GitLab/GitHub, Jira or Confluence call is about to run

Routes, in order of preference:

- **Jira / Confluence** → the panel's bridge MCP (`agentdeck-atlassian`): `jira_search`, `jira_issue`,
  `jira_comment`, `jira_create_issue`, `confluence_search`, `confluence_page`, `confluence_create_page`,
  `confluence_update_page`. Credentials live in the panel's encrypted store; the token never reaches
  this process. Bridge absent or refusing → say "not connected — connect it in Settings → Integrations"
  and continue without it. Never ask the user for a token, never write one to a file or `.env`.
- **GitLab / GitHub** → the user's own `glab` / `gh` login (or a forge MCP the user attached). Not
  logged in → say so ("`glab auth status` / `gh auth status` shows no login") and continue degraded.

1. Announce the route BEFORE each call — one line + a browser-openable link. After any create/change →
   direct link to the result. Name issues, MRs and branches by TITLE wherever the user reads, the link
   wrapped in the name; the id rides inside, never replaces it.
2. Reads are free. Any write (create/edit/comment/push/attach/transition) → a short question naming
   exactly what, then an explicit yes; silence or evasion is not a yes. Exception: a requested review of
   someone else's MR is published unasked (threads + note), deep-review §9.
3. New tracker issue: always ask, with a ready proposal (title, description, type). Assignee and
   status follow the project's convention; unknown → ask once.
4. Merging is forbidden always, even on a direct ask — the user merges. Branches: may create, ask the
   name each time. Commits: one at a time, confirm each. Review replies are writes (confirm). GitLab MCP:
   Draft on/off = title prefix `Draft: ` in `update_merge_request`; its `draft` field is not forwarded
   (400 «at least one parameter»).
5. Tracker deletion is forbidden outright; status moves and backlog reshuffles only on an explicit ask.
6. 401/403 → no silent retry; name which login or connection failed and where it is renewed (Settings →
   Integrations for the bridge, `glab auth login` / `gh auth login` for the forge).
7. A tool that "does not exist" → list the server's tools before saying so; some servers expose whole
   categories (merge-request thread replies, pipelines, job logs, MR screenshot upload, wiki) only after
   activation. Reading a job log is a read: free —
   a red job is diagnosed from its trace, never statically.
8. Pipelines are NOT waited on unless THIS task asks: no `sleep` loop, wait tool or background
   watcher. Reading pipelines and jobs is free — any number, no ask (read caps refused asked look-ups).
   A read is a snapshot: `created`/`pending`/`running` is reported as that state, never green; only
   `success` on the MR head sha is green.
9. Tracker text: wiki markup reads text between two `!` as an image macro — two `!NNN` refs in one
   Jira comment swallow the text between. Write MR refs as `[MR 825 — <title>](<url>)`. After
   every comment/description write, read it back against the draft: every link and number present, no
   macro the draft lacked; broken → fix it in the same turn.
10. Anything attached to a tracker issue (link, comment, description) points at the MR/PR, never the
    branch: the branch is deleted on merge and its URL rots.
11. GitLab MCP `mr_discussions` args: `project_id`, `merge_request_iid` (strings), `per_page` ≤100
    (default 20), `page`. Returns `{"items":[…],"pagination":…}` — jmespath starts at `items` (a bare
    `[?…]` is null). Open threads: ``items[?notes[0].resolved==`false`].{id:id,last:notes[-1].author.username}``.
    Reply: activate the `merge_requests` category, then `create_merge_request_discussion_note`
    (discussion_id = thread id).
