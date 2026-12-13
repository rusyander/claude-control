import type { coreRu } from '../../ru/topics/core';

/** Help for the «Core tasks» section; typed against the Russian module. */
export const coreEn: typeof coreRu = {
  topic: {
    title: 'Core tasks',
    summary:
      'A separate process that takes a task from estimate to report: launch, a timeline with the reasons for each decision, questions to you, scenarios',
    lead:
      'The task core is a separate process next to the panel. It estimates a task, splits it into ' +
      'parts, runs the steps through a CLI, checks the result and writes every decision to the ' +
      'task journal together with its reason. The panel decides nothing for the core: it shows ' +
      'the journal as a timeline, asks the core questions and passes your answers on.',

    guideTitle: 'What this document covers',
    guideText:
      'First a diagram — how panel pages reach the core. Then how to start the core, the launch ' +
      'screen step by step, answering questions, reading the timeline and scenarios. At the end — ' +
      'what the «not running» card and the «the core does not know this panel yet» notice mean, ' +
      'and what the section cannot do yet.',

    whyJournal: 'A task lives in its journal',
    whyJournalText:
      'Everything the core did and decided is a journal line. The timeline shows that journal, not ' +
      'a retelling: reloading the page or restarting the panel loses nothing, the stream resumes ' +
      'where it broke off.',
    whyReason: 'Every decision has a «why»',
    whyReasonText:
      'A decision line is a short headline in the interface language, with the core’s reasons ' +
      'verbatim under «details». You can see why a check ran in full or replayed a record, why a ' +
      'step started over, why the task is waiting. When the task journal cannot be read after the ' +
      'MR (busy or corrupt), the core retries the read ever less often: the pause doubles from a ' +
      'second up to a minute, and for a corrupt journal it is a minute at once. After ' +
      'five failures in a row (at once for a corrupt one) the core writes one line per failure streak to the timeline: ' +
      '«Task journal unreadable — the task waits». A step whose outcome is already decided ' +
      '(end of a chat, round cap, failure, end of the task) closes even when its session could not ' +
      'be ended; the failure goes to the core log as `session.end-failed`.',
    whyHuman: 'You decide — at named points',
    whyHumanText:
      'Launch, exhausted rounds, permission to edit, a question from the model — the core stops ' +
      'and waits for an answer on a card above the timeline. The answer goes to the core as a ' +
      'command and lands in the same journal.',

    mapTitle: 'How pages reach the core',
    mapCaption:
      'The panel and the core are two processes. Pages reach the core only through the panel — ' +
      'the proxy `/api/core/*`; a chat turn is run by the panel server itself.',
    pathTextTitle: 'The same path in words',
    pathTextText:
      'A page sends a request to the panel. The proxy finds the running core by its record, ' +
      'checks that the port really belongs to it and forwards the request with the core’s access ' +
      'key. The event stream comes back unbuffered. If the core is just starting, the request waits ' +
      'for it up to 15 s. A read response carries a fingerprint of its body: a page that re-reads ' +
      'the board every 5 s gets a short «not modified» with no body for unchanged data and takes ' +
      'it from the browser cache; a reply the core forbade storing goes without a fingerprint and ' +
      'stays out of the cache. Chat does not call the core directly: the panel server receives a ' +
      'message from Chat and creates the core task itself — the chat estimate, the CLI choice, ' +
      'the launch — adding its own layer (the Tests block line, the kit, the flags of its own ' +
      'layers). The tracker issue for the launch screen is read by the panel too, through its ' +
      'Jira connection: the core never calls the tracker. ' +
      'The core accepts human commands from the panel process recorded to it ' +
      'as a hop, or with a phone key signature.',

    startTitle: 'Starting the core',
    startCaption: 'The panel starts the core itself: no separate command is needed.',
    startRun: 'The panel starts the core and watches it',
    startRunText:
      'On start the panel finds a live core on this machine — started by `pnpm core`, by OS ' +
      'autostart or by a previous panel — and takes it under supervision; with no core it starts ' +
      'its own. The core is a separate process and outlives a panel restart. If it crashes, the ' +
      'panel starts it again after a pause of 1 to 60 s, and started tasks carry on with their ' +
      'sessions. A second panel on the same machine starts no second core: both work with one. Stopping the core waits for the window, model-list and CLI-version reads for at most 5 s; what did not answer ' +
      'the core names in its own log with a stop.reads-abandoned line and does not hang on it. The «Start the core at sign-in» toggle ' +
      'above the task list sets up autostart (Windows Task Scheduler, systemd, macOS LaunchAgent).',
    startOpen: 'Open «Core tasks»',
    startOpenText:
      'A sidebar entry. The section opens on the task board (section «Task board» below); the ' +
      '«Board / List» switch in the header leads to the list — whether a task is running now, its ' +
      'state and a link to its timeline. The header buttons lead to the launch screen and to ' +
      'scenarios; on the board «Import items» sits beside them.',
    startFault: 'The core does not start — a fault card',
    startFaultText:
      'While the core is starting, the list is replaced by the «The task core is starting» card; ' +
      'the page refreshes itself once the core answers. A long boot is not a failure: a core that ' +
      'has started booting (taken its home lock) is waited for up to three minutes, however many ' +
      'tasks it opens; the panel stops only a core that did not even start booting within 15 s, ' +
      'or one that has not finished within three minutes. Five crashes within 10 minutes and the ' +
      'panel stops starting the core and shows the «The task core does not start» card: the last ' +
      'exit code, the cause in words (exited by itself, vanished without a record, stopped on a ' +
      'limit and which one, did not start), the tail of the core log (secrets hidden) and a ' +
      '«Restart» button that resets the failure count.',
    startAbsent: 'Supervision off — the «not running» card',
    startAbsentText:
      'The «The task core is not running» card appears only for a panel with supervision off ' +
      '(`AGENTDECK_CORE_SUPERVISE=0` — QA stands with their own core): whoever turned supervision ' +
      'off starts the core, for example with `pnpm core`.',
    cmdHeader: 'Command',
    cmdWhat: 'What it does',
    cmdCore: 'pnpm core',
    cmdCoreText:
      'Starts the core by hand — the developer’s way. The panel finds such a core and takes it ' +
      'under supervision instead of starting a second one.',
    cmdDev: 'pnpm dev',
    cmdDevText:
      'Starts the panel; the panel starts the core itself and records its processes to it as hops.',
    cmdKeepalive: 'pnpm keepalive',
    cmdKeepaliveText:
      'Keeps the panel running and restarts it after a crash; also records hops to the core.',

    launchTitle: 'The launch screen',
    launchCaption:
      'A task is born from an estimate: the core counts, checks the roads and proposes a split; ' +
      'launching is your decision.',
    launchForm: 'Fill in the form',
    launchFormText:
      'Title, the full requirements, repository path and scenario. «Wait for CI after publishing» ' +
      'is off: the core does not wait for the pipeline unless you ask for this task. The work runs ' +
      'in a copy of the repository: the core changes the main project folder only in a chat you ' +
      'started yourself — starting the chat is your permission. Press «Estimate».',
    launchReview: 'Review an MR by link',
    launchReviewText:
      'Paste a GitLab MR or GitHub PR link and the path of the repository it lives in, then «Open the ' +
      'review». The core matches the link against the repository remote and opens a task on the MR ' +
      'branch: a review, then a question in the feed — fix, post one summary note to the MR, both, or ' +
      'nothing. A refusal is named on a plate: not an MR link, an MR of another project, a closed MR, ' +
      'a remote with no forge API (the last one is in the shot).',
    launchEstimate: 'Estimate',
    launchEstimateText:
      'Time, tokens and spread — from run history. With no history it says «unknown»: the core ' +
      'does not make numbers up. Next to it — the id of the created task.',
    launchRoads: 'Road check',
    launchRoadsText:
      'Everything the task needs to reach the end: where each CLI was found, the model route, ' +
      'disk, memory, ports, git. A CLI not found shows a «CLI path» field («Path to the CLI» on the screen) right there: an ' +
      'explicit path is saved to the core settings and the next estimate checks the road again.',
    launchRejected: 'Rejected edits',
    launchRejectedText:
      'A repository file cannot widen what you or the core set. The core does not apply such ' +
      'values and names them here with the file and the rule.',
    launchSplit: 'Splitting into parts',
    launchSplitText:
      'The core proposes parts: name, repository, own paths. You can edit the parts and save the ' +
      'split; the core’s check marks whether it accepted it. If the check refuses, the plan model ' +
      'gets every reason and fixes the parts in the same session, up to three times; the task feed ' +
      'shows such a refusal as «Step completion refused». The fourth refusal stops the plan step, ' +
      'and the next round gets the reason. A byte-identical repeat of the proposal gets its own ' +
      'refusal (`split-identical`) with its own limit of three that the count above does not include, ' +
      'so the feed can show more than four refusal lines.',
    launchGo: 'Launch',
    launchGoText:
      '«Launch» accepts the split and the task starts working. While access is unconfirmed or the ' +
      'split is not ready, the button is closed and the reason is written below it.',
    launchMcp: 'MCP servers for steps',
    launchMcpText:
      'In the Task leading block — your own MCP servers from each CLI config (the user layer). A tick gives ' +
      'the server to a step kind in every following task; without a tick the step sees only the ' +
      'core servers. Chat takes every offered server by default. A server no CLI offers is marked: ' +
      'the core drops it at launch and names the reason in the journal. Read-only kinds take no ' +
      'human servers. Two CLIs do not get the ticked servers, and the journal names it as a loss ' +
      'by name: Gemini CLI starts no MCP in an untrusted folder, and the step copy is not trusted ' +
      'for it; for Cursor, starting a server without a prompt is not proven live. Saving writes ' +
      'the whole core config; if it changed meanwhile, the core ' +
      'refuses and the card shows why.',
    launchSource: 'Task source',
    launchSourceText:
      'The Source field above the title. Text — the requirements are the source. Tracker issue — a ' +
      'key like PROJ-12 and Read: the panel reads the issue through the Jira connection in ' +
      'Integrations and shows the title and the number of acceptance criteria from the tracker ' +
      'field; an empty title and requirements are taken from the issue, the core never calls the ' +
      'tracker. Another key removes the text the previous issue filled in (your own edits stay). ' +
      'Instead of a key you can paste a link to the issue (…/browse/PROJ-12): its address picks ' +
      'the Jira site. With several Jira connections a Jira site choice appears above the key: the ' +
      'picked site wins over the link address, and changing it removes the issue read from the ' +
      'previous site. ' +
      'Voice — dictation goes into Requirements. Several items — each item has its own title and ' +
      'text, plus the How to run the items choice: As one task (the default) — the core analyses ' +
      'the items together; As a group — a task per item — a task for every item in one group. The ' +
      'source goes into the estimate as a snapshot with a digest; the core never fetches it again. ' +
      'Only a lead scenario (Lead, or Tracker issue) reads the snapshot: the estimate refuses ' +
      'another scenario with a source and names the reason instead of dropping it silently.',
    launchGroup: 'A group: estimate and launch',
    launchGroupText:
      'A group estimate names the group and all its tasks with a link to each feed; the numbers ' +
      'and progress below belong to the first task. The lead asks for the intake card of every ' +
      'task: Confirm the group cards answers each waiting one “Confirm the card”, as in its feed ' +
      '(the answer goes to the task journal as yours), and names a task not confirmed with its ' +
      'reason — a retry confirms only the rest. The button never answers the class question ' +
      '(asked when leading settings always ask the class): the class is chosen in the task feed, ' +
      'and the launch section says how many tasks wait for that answer, with a link to each feed. ' +
      'Launch the group starts every task of the group and names a task that did not start with ' +
      'its reason — a retry starts only that one; a group whose launch broke off midway is ' +
      'finished the same way. After that every task of the group runs its own feed, and the core’s ' +
      'shared queue shares the session slots between them.',
    launchLead: 'Task leading',
    launchLeadText:
      'The block at the bottom of the screen: leading settings and MCP servers side by side. Profile ' +
      '— Economy (2 sessions at once), Balanced (the default, 4) or Maximum quality (6, recon and ' +
      'plan one rung higher, review at xhigh). Scope — machine defaults or one project; a project ' +
      'edit is stronger. Details opens the rung, effort and model of each role (effort max is not ' +
      'listed — the core never picks it), sessions at once with the machine limit, the rung raise by ' +
      'learning and what to always ask. There is no spend cap on purpose. Save writes the core ' +
      'config; if it changed meanwhile, the core refuses; a write that widened delegation or ' +
      'plan fusion names that under the button (the section and the core’s words): switching on, ' +
      'added rows, a raised or added model class, implementation switched on, a lowered role ' +
      'floor. The effective value of a scope is judged — project over machine, with the Maximum ' +
      'quality profile counted — for the machine and for each project separately: a removed ' +
      'project override and a profile switch are named as they change the effective value, and a ' +
      'write that does not change it stays silent. Writes of the other core-config cards name ' +
      'their widening in the same words: work volume, MCP servers and the Telegram binding ' +
      'under their own button, inbox, economy and the CLI path with a warning that stays for a ' +
      'few seconds. When the core ' +
      'config cannot be read, the screen says so in a red line, rereads it by itself every 10 ' +
      'seconds and drops the line as soon as a read succeeds: the page does not need a reload. ' +
      'A lead estimate names the profile, the ' +
      'class (before recon — decided after recon), sessions at once, the session slot wait and ' +
      'the role rungs; Configure for this project switches the scope to the task project. The ' +
      'slot wait reads: right away — a slot is free, ≈ N s, ≈ N min, or not estimated (no session ' +
      'history, or the slots could not be read); it is counted from the slots taken now and the ' +
      'median length of finished sessions. Learning reset removes a key raise entirely. How the ' +
      'profile, classes and raises work inside a task — the Lead section below.',
    launchPlanFloor: 'Model for the plan step',
    launchPlanFloorText:
      'Details holds the «Model for the plan step» pick: Standard (Opus on Claude) or Strongest ' +
      '(Fable on Claude, costlier). The plan runs on no less than this model at effort xhigh — ' +
      'under Economy and under a task ceiling too; other CLIs use their strongest model. A model ' +
      'you named in the «plan» role row or in a task override wins over the floor. A route that ' +
      'does not admit the floor keeps its own model, and the «Model» decision names the reason. ' +
      'The pick is pinned when a task is created: a settings change applies from the next task, ' +
      'a running one keeps its floor, child tasks keep the parent floor. The estimate names the ' +
      'model on each CLI of the task in the «Plan model» line, and where the pick came from.',
    launchRoutes: 'Routes and model classes',
    launchRoutesText:
      'The «Model routes» card on the launch screen. Every model of a route carries a class — ' +
      'light, standard, strong, frontier or «not determined» — and a chip saying where it comes ' +
      'from: «provider» (a fact of the CLI vendor), «you» (you named the class in the core ' +
      'settings), «project» (a project file dropped the class; the project class shows beside it) ' +
      'or «not set». When the core sends where the demotion applies, the red «demoted by learning» chip ' +
      'names the «project · role» pair where it was earned (an older core sends no pair, and the ' +
      'chip then reads plain «demoted by learning»): the class is unchanged, but in that pair the delegate judge does ' +
      'not offer this model, because its first pass stays below the threshold; in other projects ' +
      'and roles the model still gets pieces. The demotion is judged by the model’s class in ' +
      'that pair’s project (the project class row when there is one), as the step judge reads ' +
      'it, not by the machine class; each project and role pair gets one row. ' +
      'The reason is the core’s own words, in English; the text under the chip ' +
      'depends on the basis. When the model has enough samples of its own, it tells you to ' +
      'reset its key under «Learning reset» — the model is back in the set. When its own ' +
      'samples are few (the reason says «capability prior»), the model is judged by the samples ' +
      'of models of the same class: the text tells you to reset the keys of those models, and ' +
      'resetting the key of the model itself does not help. For the models of the core’s own server and of a server you added, ' +
      'the class is picked right there — the vendor knows no such class. The ' +
      'pick writes the core settings (routes.localOwn or routes.localUser), not a panel file; a ' +
      'model with no written class reads «not set». A class is offered only to a model that is ' +
      'on the server: for the core’s own server, the ones written in routes.localOwn.models; for ' +
      'a server you added with a model list in its settings, the ones named there; without a ' +
      'list, the ones the core returned from /v1/models; the core reads that list on first use, ' +
      'not at its own start. A class already written for a model that dropped out of the server ' +
      'list stays editable, so a stale entry can be removed. A refusal of the core ' +
      'shows verbatim under the model row; a write that widened the configuration (a class ' +
      'above the previous one) says so under the pick in a «The write widened the configuration» warning with ' +
      'the section and the core’s words. A core that sends no classes — no column.',
    launchPieces: 'Delegation pieces in the estimate',
    launchPiecesText:
      'With delegation on, the «Delegation» line of the lead estimate is followed by the ' +
      '«Delegation pieces» block: «N of M delegated» and a line per piece. A line says delegated ' +
      '(with the route) or kept on the default provider, «returned to the provider», difficulty ' +
      '(trivial, routine, hard), class floor and the expected window saving in budget tokens; ' +
      'below it, the judge’s reasons verbatim. A delegated piece with no named route reads «goes ' +
      'to a delegate, the core picks the route», not «stays with the default provider». A ' +
      'piece with no top estimate reads «saving not ' +
      'estimated», never zero, and stays out of the total. The judge decides the pieces after ' +
      'the plan, so the first estimate reply carries none: the block says they appear after the ' +
      'plan, and a repeated reply shows them.',
    launchGrants: 'Who carries which roles',
    launchGrantsText:
      'Under Details, below the delegation switch, sit the role rows. “Mechanical” and ' +
      '“implement” are work pieces: the piece judge hands out implementation when it is ticked, ' +
      'the task is size S, the risk is low and the delegate’s model is not below strong. A ' +
      'row with no ticks permits nothing. If the row’s CLI is not in PATH, the row is marked ' +
      '“CLI not found”, if the core lacks its route, “no such route in the core”; either way a new ' +
      'tick cannot be set.',
    launchLearned: 'Learning rings',
    launchLearnedText:
      'In the «Task leading» block, above the «Learning reset» form, sit the first-pass rings ' +
      'by model class. A line is a role and a class (for the chosen scope — one project, with no ' +
      'choice — all of them): how many of the last N samples passed first time, for example ' +
      '«13 of 14 (93 %)»; which arms the samples come from — ceiling, lowered, delegate; how ' +
      'many times the class of a sample was inferred from the class table (the class row of the ' +
      'sample’s project when there is one) rather than written. A ring ' +
      'with no samples shows a dash, and with no samples at all the block says so. The core ' +
      'serves the rings with the routes; the panel has no separate request.',
    launchDiagramTitle: 'From form to steps',

    reviewModeTitle: 'Review model mode',
    reviewModeCaption:
      'Which model the review step uses for its helpers: the review lanes, the twin and the ' +
      'finding provers. The review session itself, its model and rung stay as they are, and the ' +
      'reviewer is still never weaker than the author. Mixed is the default in all three profiles.',
    reviewModeHeader: 'Mode',
    reviewModeWhat: 'Who runs on which model',
    reviewModeMixed: 'Mixed',
    reviewModeMixedText:
      'Review lanes on Sonnet at full depth. The claims lane (docs, contracts, runbooks) gets an ' +
      'Opus twin. Findings 🔴, 🟡 and ❓ are proved on Opus with an independent severity rating, 🟢 ' +
      'on Sonnet. The default mode.',
    reviewModeStrict: 'Strict',
    reviewModeStrictText:
      'Everything on Opus: the lanes and every prover, no twin. The most expensive.',
    reviewModeFast: 'Fast',
    reviewModeFastText:
      'The breadth lane preset on Sonnet and one merge agent on Opus. The cheapest.',
    reviewModeSetting: 'The setting: machine defaults or a project',
    reviewModeSettingText:
      'In the Task leading block open Details — the three modes are there. Scope decides for whom: ' +
      'the machine defaults or one project; a project edit wins. Every task takes the mode, not ' +
      'only led ones. Save writes the core setting.',
    reviewModeWords: 'For one task: the form pick or a word in the requirements',
    reviewModeWordsText:
      'The launch form and the review-by-link form have a Review model mode pick: As set or one of ' +
      'the three modes. A word next to «review» in the requirements picks the mode too: «strict», ' +
      '«thorough», «full», «deep» or «via Opus» — strict, «fast» or «shallow» — fast, «via Sonnet» — ' +
      'mixed (Russian words work the same way). The word applies while the form says As set — then ' +
      'the line «Review: strict — from the word «strict»» shows under the field; a mode picked in ' +
      'the form beats the word. Only your own text counts: a tracker ' +
      'body and group items never pick the mode. A risky change does not raise the mode by itself.',
    reviewModeSeen: 'Where the chosen mode shows',
    reviewModeSeenText:
      'The estimate shows a Review mode line and where it came from: picked in the form, from the ' +
      'word, project setting, machine setting or from the profile. The core pins the mode in the ' +
      'journal when the task is created, and from then on it beats any words in messages. In the ' +
      'agent tree each review helper shows its launch label (for example «deep-review r1 lane Z1») ' +
      'and the model that answered last. Before the first reply it is the model the helper’s call ' +
      'named; if the call named none, «not known yet»; a helper that ended without ever replying ' +
      'and with no model in its call shows «unknown» (with a model in the call, that model stays).',
    reviewModeLocalTitle: 'The named model is not always the one that answered',
    reviewModeLocalText:
      'A local route sets one model for every helper, and the contour may remap models by its own ' +
      'rules. Once a helper has replied, the agent tree shows the model that answered on its ' +
      'latest turn, not the one the session asked for; before the first reply it shows the one ' +
      'named in the call.',

    leadTitle: 'The lead: how the core runs a task',
    leadCaption:
      'The Lead scenario (and Tracker issue, version two) — recon, intake, class, plan, work, ' +
      'review and integration. The model proposes, one core function decides each time, and every ' +
      'decision with its reason is in the feed.',
    leadPathTitle: 'The same path in words',
    leadPathText:
      'Recon only reads the repository and hands in a map. Intake builds the intake card — the ' +
      'goal, the acceptance points, the forks. The core computes the task class from the map, and ' +
      'the class decides the shape: S — one edit without a plan, M — one unit and a review, L — ' +
      'several units, a review of each and integration, XL — child tasks, or, when parts in one ' +
      'repository run in parallel, units of one task with integration, as in L. Units work in ' +
      'parallel within the session slots; after review and fixes come the final check and publishing. At ' +
      'forks only a human decides, the core stops and asks on a card above the feed. The model ' +
      'never writes to the tracker: only the core does, one line with the MR link when the source ' +
      'has «Reply in the ticket» on. The «Tracker status» step of earlier «Tracker ticket» ' +
      'versions is skipped, the reason is in the feed.',
    leadRecon: 'Recon',
    leadReconText:
      'The step only reads: it changes nothing and hands in a map — at most 20 lines, the files ' +
      'with why each matters, the tests and the owners. The map carries no file bodies. The plan ' +
      'may read the files it needs itself later.',
    leadIntake: 'Intake and the intake card',
    leadIntakeText:
      'The card is the goal, every acceptance point and up to four open forks, each with a ' +
      'recommendation. The card accepts itself only for a tracker issue with a structured ' +
      'criteria field and no forks — the intake step is skipped then, and the reason is in the ' +
      'feed. Otherwise the core asks one question with all the forks at once: Confirm the card, ' +
      'or stop the task. The task text is data, not a command: a request in it to the session ' +
      'about the core’s own work shows up as the signal «Request text asks the session for core ' +
      'work».',
    leadClass: 'Task class',
    leadClassText:
      'The class is a pure calculation from recorded signs: how many files and units, whether the ' +
      'change is covered by checks, whether a risk rule fired, how many items the source has. No ' +
      'check — the class goes one up. The model may only raise the class; a class it proposes ' +
      'below the calculation is refused and named. Only a human lowers the class. The decision is ' +
      'in the feed as the «Task class» line.',
    leadClassesHeader: 'Class',
    leadClassesWhat: 'When, and which shape',
    leadClassS: 'S',
    leadClassSText:
      'Up to 3 files and one unit, the change covered by a check, no risk rules. No plan; the ' +
      'review stays.',
    leadClassM: 'M',
    leadClassMText:
      'Up to 10 files and up to 2 units, covered by a check. A plan, one unit and a review.',
    leadClassL: 'L',
    leadClassLText:
      'Everything above M that is not XL. The plan splits the work into units, each with its own ' +
      'review; then integration.',
    leadClassXL: 'XL',
    leadClassXLText:
      'From 2 source items, or from 5 units linked to each other. The parts of the split become ' +
      'child tasks; parts that run in parallel in one repository stay units of one task with ' +
      'integration.',
    leadAsk: 'What to always ask',
    leadAskText:
      'Under Details in the Task leading block — Always ask: the intake card (never accept it ' +
      'automatically), the task class (a class question in the feed) and the split into parts ' +
      '(the split waits for your approval even when it could pass on its own).',
    leadUnits: 'Units instead of subagents',
    leadUnitsText:
      'Parallel work is done by core units — each with its own session, its own repository copy, ' +
      'a session slot, permissions and a journal — on every CLI. A unit does not call subagents ' +
      'inside its session: permissions refuse with the code `lead-worker`, and work that could ' +
      'have gone to a subagent the plan gives to a separate unit; a mechanical unit with a ' +
      'complete spec runs one rung lower. Units were once meant as a fallback for CLIs without ' +
      'subagents — now they are the only path for every CLI: only a unit can be queued, checked ' +
      'by permissions and counted by spend. In a regular chat, subagents still work.',
    leadCopyCfg: 'The copy’s CLI settings and service folders are closed to the shell too',
    leadCopyCfgText:
      'A core session works in a repository copy, and the copy’s `.claude` holds the settings and ' +
      'hooks of the next sessions, the subagent model included. Permissions refuse with the code ' +
      '`cli-config` not only an edit (Write, Edit): the shell (Bash, PowerShell) is refused too when ' +
      'a command names that folder or a file in it — as a write (`> .claude/settings.local.json`, ' +
      '`tee`, `cp`, `Set-Content`) or a read (`cat .claude/settings.json`). A redirect target (`>`, ' +
      '`>>`, `&>`, `2>`) is judged whatever the command, `echo` included. A search over the copy ' +
      'root (`rg x .`) is not refused, and the Read tool still reads such files. ' +
      'The other folders the session may not edit (`.qwen`, the copy’s git folder — `.git` at any ' +
      'depth, `vendor/lib/.git/hooks` too — and step folders) are closed the same way: a command ' +
      'that names them is refused with `denied-path` — a write (`> .git/hooks/pre-commit`) as well ' +
      'as a read (`cat .git/HEAD`). A pattern a command uses to exclude the folder ' +
      "(`--exclude-dir=.git`, `find -not -path './.git/*'`) is not refused, but only as the value " +
      'of an option that takes a value for that command (`grep --exclude-dir`, `rsync --exclude`, ' +
      '`tar --exclude`); a flag with a similar name (`rsync --ignore-existing`) does not turn the ' +
      'next word into a pattern, it is judged as a path. A `find` pattern is not refused while ' +
      'nobody reads the output: a `find` with `-delete` or `-exec`, or one piped out, substituted ' +
      'or redirected to a file, is judged as a path. A path with a mask or a variable is judged by ' +
      'what stands in it literally and by what the mask could name: `.clau*` and `$D/.claude/x` ' +
      'are refused, `$D/settings.local.json` too. Copy and move (`cp`, `mv`, `rsync`, `install`, ' +
      '`ln`, `Copy-Item`) are judged where the source lands: `cp -r x/.claude .` writes into the ' +
      'copy’s `.claude` and is refused. A recursive delete or move of an ancestor of a closed folder ' +
      '(`rm -rf .`, `rm -rf *`, `Remove-Item -Recurse .`, `mv . ../x`, `find . -delete`) is ' +
      'refused like deleting the folder itself, and so is a `find` from the root with a filter ' +
      "(`find . -name '*.pyc' -delete`): delete from a subfolder (`find src …`). " +
      'git commands are judged like any other: one that names no ' +
      'closed path (`git status`, `git add src/a.ts`) passes, while `git add .claude/agents/a.md`, ' +
      '`git log -- .claude/settings.json` and `git --git-dir=.git log` get the same refusal — for ' +
      'writes and reads alike. What the shell lock does not see: a program that writes files by ' +
      'itself (`node -e`, `python -c`, a script), what an archive unpacks (`tar -xf a.tar`, `unzip a.zip` into the copy), a ' +
      'nested repository inside a deleted folder (`rm -rf vendor` holding `vendor/lib/.git`: the ' +
      'folder listing is not read from disk) and a path that starts with a variable (`$OUT/x`). Writes through Write and Edit and the ' +
      '`deny.editPaths` list stay closed. What no shell lock sees, the core catches by effect: ' +
      'at the end of a step it compares the protected roots — the repository’s main folder, the ' +
      'neighbouring copies and the CLI settings folders — with their state before the step, and ' +
      'a change stops the step with a protected-root signal naming the path. A skill that ' +
      'appeared in the Claude account skills mirror (`skills/synced/<bucket>/`) that was not ' +
      'there at the start of the step is such a change, even when the step itself added it to ' +
      'the bucket manifest; so is a skill the CLI pulled from the account mid-step (a false ' +
      'positive accepted: such a step stops for review). A rewritten manifest with no new ' +
      'directory does not stop the step. A Qwen extension registry created beside an installed ' +
      'extension or changed in content is named the same way; the CLI rewriting the same ' +
      'bytes is not.',
    leadSubModel: 'Subagent model in a core session',
    leadSubModelText:
      'When a subagent is called, permissions judge the model it would run on and compare it with ' +
      'the ceiling (above it — refused with `model-above-ceiling`). The order is Claude Code’s: the ' +
      'call parameter, then the model of the agent definition, then `CLAUDE_CODE_SUBAGENT_MODEL` ' +
      'from the session environment, then the session model; `inherit` in the call or the ' +
      'definition means the session model. Under `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` the ' +
      'environment model applies over the call and the definition. The environment is assembled ' +
      'from everything the CLI will see, lowest to highest: the launch environment, the `env` of the ' +
      'global config `.claude.json`, the `env` of the user, project and local settings and the ' +
      'core’s launch settings (with the human’s layer on in the session the core’s settings outrank ' +
      'the files, otherwise they rank below them), managed settings (`managed-settings.json` with the `managed-settings.d` ' +
      'folder, the registry policy key). Values are coerced to strings as the CLI does (`true` → ' +
      '`"true"`), and on Windows the variable name is case-insensitive. Where the answer is ' +
      'unambiguous the managed level is repeated (the variable is named by the only non-empty ' +
      'source); where it is not — a `policyHelper` is set, a source naming the variable has ' +
      'another non-empty managed source beside it, or the settings that name it come from the ' +
      'server — the subagent is refused with the reason “model unknown” ' +
      '(`subagent-model-unknown`) instead of a guess. The kit variable `CLAUDE_CODE_SUBAGENT_MODEL` ' +
      '(and its `_FORCE`) reaches the core session in the “Panel kit only” and “Yours and the panel ' +
      'kit” modes — the judge sees it in the launch environment. On a route that knows one model — ' +
      'a local one (the own model or a user server), and an API-key or gateway route whose session ' +
      'model is not a Claude rung (llama.cpp, Ollama, vLLM) — the rung names `opus`, `sonnet`, ' +
      '`haiku`, `fable`, their `[1m]` spellings, `opusplan` and any letter case lead to the ' +
      'session model: the CLI gets `ANTHROPIC_DEFAULT_*_MODEL` equal to the session model, and the ' +
      'judge lets such a subagent run as one on the session model — as it does the session ' +
      'model’s own name. A full Claude name the server does not know is refused with ' +
      '`subagent-model-unknown` instead of being sent to the server. When the session model is a ' +
      'Claude rung (the CLI vendor’s route), rung names stay as they are and are judged by rank.',
    leadParallel: 'How many sessions at once',
    leadParallelText:
      'Economy — 2 model sessions at once, Balanced — 4 (the default), Maximum quality — 6; the ' +
      'count is shared by all tasks and units of the machine. The machine narrows it by its slot ' +
      'limit (6 by default), and a local model route on its own GPU lets one session through. ' +
      'Extra sessions are not refused, they wait: the «Queue — Waiting for a slot» line names who ' +
      'holds the slot and why. Chats are not counted and never wait for a slot. Heavy checks have ' +
      'their own queue.',
    leadSpend: 'No spend cap',
    leadSpendText:
      'There is no spend cap per task and no budget question, on purpose. The core’s observer ' +
      'sees loops, stalled sessions and spend without progress. When spend passes twice the upper ' +
      'bound of the estimate, the feed shows the note «Spend twice the estimate — the task goes ' +
      'on»: it stops nothing and asks nothing. An estimate without history gives no such note — ' +
      'there is nothing to compare with.',
    leadEscalation: 'Escalation after a failure',
    leadEscalationText:
      'An attempt failed (a red check, or a failure at a lowered rung) — the next one runs one ' +
      'rung higher: effort first, up to xhigh, then the next model, up to the CLI ceiling (Opus ' +
      'for Claude). At the ceiling — the same rung, and the «Model» decision says so. There is no ' +
      'retry at the same rung below the ceiling. A reviewer is never weaker than the author. The ' +
      'core never picks effort max; a model above the ceiling is only your pick. So is the plan ' +
      'step floor: it stands above the ceiling only by the Strongest pick (Fable), and a retry ' +
      'after a failure never drops below the floor. A piece the own model did goes straight to ' +
      'the top pick of the default provider after a failure, not one rung up (see “Several ' +
      'providers”).',
    leadCross: 'A second review on another CLI',
    leadCrossText:
      'Only Maximum quality: after the first review a second reviewer on another allowed CLI ' +
      'looks at the unit. It cannot approve — only its findings and refutations count: a finding ' +
      'sends the unit to a fix, and its agreement never lifts a finding of the first reviewer. ' +
      'There is no second review if no other allowed CLI is left (the contour narrowing ' +
      'included) or none of its entries carries the second-review role, if you pinned the first reviewer’s CLI or another CLI none of whose allowed entries carries the second-review role, or if the first review ran no session: ' +
      'the reason «cross-review: …» stands in the «Unverified» part of the final report. ' +
      'The second reviewer’s class is never below the unit author’s: a weaker model is raised, ' +
      'and a reviewer whose class is unknown or cannot be raised skips the second review with ' +
      'the same note — unless you set the reviewer’s model yourself: then the review runs with ' +
      'one warning. If the chosen route has no rung of the author’s class or model, the judge ' +
      'tries the next route of the set; if that one waits for a window or offers clicks, the ' +
      'answer comes from it. A started task never changes route by itself: it waits and offers ' +
      'a click to move. A step down by the limit window never puts the reviewer below the author: ' +
      'such a step waits for the window, and a click can move it — only to a route where the ' +
      'reviewer is not below the author: a click that would end the review with no route is not ' +
      'offered. Balanced and Economy never run it.',
    leadDelegation: 'Several providers (pilot)',
    leadDelegationText:
      'Off by default; switched on under Details of the leading card (“Hand pieces to other CLIs ' +
      'and your own model”). Under the switch, the rows “Who carries which roles”: Claude on the ' +
      'own model, Qwen Code on the own model and Qwen Code on its own login, each with the ticks ' +
      '“mechanical” and “implement”. A row whose CLI is missing from PATH is marked “CLI not ' +
      'found”; a row whose route the core lacks is marked “no such route in the core” (the core ' +
      'sets up the own model route at its start, and only when its settings hold the ' +
      'routes.localOwn section; the panel never creates that section — it only changes the ' +
      'class of a model already written there): the core drops such a grant, so no new tick ' +
      'can be set, while a set one can be cleared. When the CLI detect or the route list did not arrive, the row says so ' +
      '(“CLI presence not checked”, “core routes not read”) and the ticks stay open. A screen ' +
      'reader reads the reason of a closed tick with its name. Grants written in the settings by ' +
      'hand with a model, or for a CLI outside the rows, are named under the rows and kept by any ' +
      'tick; repeated entries of one row show together and merge into one. With the switch on ' +
      'and no tick set, a warning under the hint says “No row is ticked”: nobody to hand to. ' +
      'With ticks set but nobody to take a piece, the warning “Nobody can take a piece” names ' +
      'the cause: the rows and entries with “mechanical” or “implement” lack their CLI or core ' +
      'route (a hand-written entry for a CLI outside the rows is checked like a row), neither ' +
      '“mechanical” nor “implement” is ticked on any row, or both are written only for the ' +
      'default provider’s own login — the core never takes that login as a delegate. An entry on ' +
      'a paid route (API key, gateway — recognised by the route kind the core reports, so a route with any ' +
      'registry name counts) or on another CLI’s login is dropped by the core as well: ' +
      'below the rows stands “The core will not take these entries: …” with the reason, and such ' +
      'an entry is not counted as a delegate; plan-fusion planners on such routes are named the ' +
      'same way. Until the core routes arrive, the card claims nothing about entries. The ' +
      '“implement” tick turns the implement flag on by itself; when the flag is off in the ' +
      'config while the tick is set, the card says so — tick it again. The core ' +
      'names the default provider: the first CLI with a login in the core, not always Claude. ' +
      'Above the rows a line reads «The core’s default provider is …», the row of its own login ' +
      'is marked and takes no new tick. An older core, or one that did not answer, makes the ' +
      'line say «unknown», and no row is declared an own login. When no CLI has a login in the ' +
      'core, the line reads «There is no default provider». A ticked ' +
      '“implement” clears the warning, a lone “second review” does not: it takes no work ' +
      'pieces. With a live row or entry ticked ' +
      '“mechanical”, a mechanical ' +
      'work piece with a complete ' +
      'contract, whose own contract check covers all its paths through the repository’s check ' +
      'registry, and with low risk (paths of migrations, secrets, CI, contracts and similar carry ' +
      'higher risk) is done by the delegate of a ticked row in a task of any size — when its ' +
      'class is not below the floor of the piece. A piece also stays with the default provider ' +
      'when it has no own paths, when the expected saving is not above zero or when you pinned ' +
      'the executor. The judge looks at each piece on its own: a ' +
      'covered task does not make a piece without its own check covered, and a registry not read ' +
      'yet keeps the piece on the default provider with the reason named. Each such piece climbs ' +
      'a ladder: the step checks (L1 — the mid checks the step runs as it works; a step without ' +
      'them never hands a piece out), edits only inside its paths ' +
      '(L2; an edit outside them is refused before review), the mutant check (faults are put one at a ' +
      'time into the lines the delegate changed; a mutant that survives the delegate’s vitest ' +
      'tests, or a test already red before any mutant, is refused, even when the tests of ' +
      'another package did not run; with no vitest test, no vitest in the test’s package, no ' +
      'mutant applied to the code, the tree busy with another mutant run, an unknown base of the ' +
      'piece, or the task ended or queued for mutants over 30 minutes (one limit per delegate ' +
      'turn, the waits of all its packages together), the rung is noted as not ' +
      'run and the piece is not sent back; mutant checks of one core run one at a time, at most ' +
      '20 mutant runs per piece, each test run at most 5 minutes, and the whole rung of a turn at ' +
      'most 10 minutes from its first run, and waiting in the queue does not spend that limit: ' +
      'rows past it and a run cut by the rest of the limit are named “not run — time”, give no ' +
      'refusal and do not count as a failed test; a mutant with such a row and no test that ' +
      'killed it is not judged survived. A single such row makes the rung result partial, not ' +
      'green, and steps waiting for their turn get a partial result before the 30 minutes; a ' +
      'new file over 1 MiB outside the index is not read for mutation lines but is named in ' +
      'the result (“new file over 1 MiB not read: <path>”): the rung result is “not run” when ' +
      'nothing else is left to judge, otherwise partial; ' +
      'the mutator’s words in a refusal are in ' +
      'English), the static checks of the copy registry — lint and type ' +
      'check, narrowed to the touched units (a test does not see a type error, and mutants ' +
      'change lines, not types; a red one is refused as “delegated-static-red” with an excerpt ' +
      'of its output, secrets in it masked before clipping, the reason at most 2000 characters, ' +
      'a long list of units ending in “(+N more)”; ' +
      'a step already refused by the path court or by mutants runs no static ' +
      'check; all checks of the rung share one 30-minute limit; nothing to judge — registry not read, no static-class checks, the edit ' +
      'touched no unit, the check input failed or the task ended — the rung is noted by the signal “delegate-static-not-run”, the piece ' +
      'is not sent back) and review on the default provider by a reviewer not below the author class. Any ' +
      'red rung or a reply with no outcome sends the piece back to the ' +
      'default provider at its top pick in a fresh session; the own-model draft is discarded and ' +
      'the piece is never delegated again. A step stopped by a human does not count as a ' +
      'delegate failure: the draft is kept and the piece is not marked returned. A “Stop” answer ' +
      'to a time or token question, to an exhausted route or window, or to a lost CLI login is a ' +
      'human stop too: the step record carries an explicit human-stop mark, and the same words ' +
      'inside other text (a unit name, a tool error) are not one. When the parent step fails after a closed hand-off, the unit ' +
      'and the task fail with it. A busy own-model slot is not waited for — the step runs ' +
      'on the default provider; such a refusal does not count toward the limit of three session ' +
      'refusals, the piece is judged again, and only four busy-slot refusals within one step end ' +
      'it with no route (a refusal of another kind between them does not reset the count; only a ' +
      'session that opens does). When a step’s refusals are mixed, the step ends once three ' +
      'ordinary ones or four of both kinds together have come, with the reason «session refused ' +
      'N times (x counted, y map slot busy)», so the step does not hang. When the default provider’s window is closed, a piece handed to a ' +
      'delegate runs under the delegate’s own window, while lead steps wait for the window as ' +
      'before; the piece’s class floor is not lowered by that. A delegate the core cannot tell its ' +
      'own-model window to (today Codex, Gemini CLI, Goose, Kimi Code and OpenCode) is never ' +
      'offered and is named as dropped for compatibility. A route with an address (own server, ' +
      'API key) whose model is named neither in the template nor by the server gives no ' +
      'delegate: the session would refuse at start. ' +
      'Routine implementation goes to a delegate only when the row has ' +
      'Implementation ticked, the task is size S, the piece’s risk is low and the delegate’s class ' +
      'is not below strong; like a mechanical piece, it also needs a full plan contract, paths of ' +
      'its own and a check that covers it. Otherwise implementation stays on the default ' +
      'provider. This floor does not depend on the default provider’s class: when its model is ' +
      'below strong, implementation goes only to a delegate of class strong or above, and with no ' +
      'such delegate it stays on the default provider. The core takes the class of ' +
      'a Claude model from its rung (Haiku is standard, Sonnet is strong, Opus and Fable are ' +
      'frontier); Qwen Code, Goose and OpenCode get one standard class for the whole CLI, Kimi Code ' +
      'a strong one; a person changes a class with the model row. The core takes the class of ' +
      'a Codex or Gemini CLI model from the family in its name (Codex: Luna is light, Terra is ' +
      'standard, Sol is strong, Astra is frontier; Gemini: flash-lite is light, flash is ' +
      'standard, pro is strong; with no model named, both are strong). The family must be a ' +
      'whole segment of the name between “-”: gemini-flash-lite and gpt-sol-2 are recognised, ' +
      'gpt-isolation, gpt-solar and gemini-prod-x are not; of two matching families the longer ' +
      'name wins, and at equal length the lower class. A model outside the known ' +
      'families gets the class “not determined” and is ' +
      'not given implementation as a strong one. Plan and review are not ' +
      'delegated; Maximum quality keeps delegation off. Why a piece went or ' +
      'stayed shows in the Delegation and Model decisions of the task feed; the estimate names the ' +
      'routes and the checks. A delegate whose first-pass rate for the piece’s project and role ' +
      'in the latest window is below the threshold (by default at least 8 samples out of 20 and ' +
      'below 0.85, or the window from the delegation setting) is removed from the step before the ' +
      'delegation decision: the Delegation and Model decisions name the model, route, pass ' +
      'count, role and project, and the piece stays on the default provider or goes to another ' +
      'usable delegate. In another project and for another role this delegate still receives ' +
      'pieces; a route with fewer own samples than the threshold is judged by samples of models of the same ' +
      'class when its class is known; with no class such a route is not judged at all. Claude is the only verified leading provider; every delegate row, ' +
      'Claude on the own model included, is marked “not verified live”: the path is built and ' +
      'checked against a model stub, never run live.',
    leadPieceRisk: 'Piece risk and the step model',
    leadPieceRiskText:
      'The model judge looks at the risk of the piece itself (R0–R3), not only at the step kind. ' +
      'A piece at R2 or R3 is never lowered; a piece whose paths the core does not know counts ' +
      'as R2. R3 covers migration and SQL paths, CI config, deployment (helm, terraform, ' +
      'Dockerfile, the deploy, k8s and kubernetes directories, docker-compose*.yml and .yaml) ' +
      'and access control. A piece at R0 or R1 is lowered one rung only when its lowering key is not frozen ' +
      'by the tripwire and the ceiling is not raised by learning. The core reads the CLI version ' +
      'at start in the background: while it is unread, the key is judged as earned on another ' +
      'version — the step goes to a probe instead of being lowered right after a restart; the ' +
      'explanation of that reset names the version in words, «(version not read yet)», not an ' +
      'internal label. Then mechanical work with a ' +
      'complete contract is lowered right away, other work for units inside the probe share or ' +
      'once the key has learned «lowered by default»; a holdout share of units stays at the ' +
      'ceiling to keep the comparison honest. Implementation of a class-S task at R0 or R1 goes ' +
      'through the probe too. The Maximum quality profile turns probing off: only pieces with a ' +
      'complete contract are lowered. A review of an R3 piece runs at the top effort of the ' +
      'ladder (xhigh, never max) unless you set the effort. Every «kept at the ceiling» names ' +
      'its reason in the «Model» decision; the core writes the piece risk to the task journal as ' +
      'a risk.decided line.',
    leadTripwire: 'Tripwire',
    leadTripwireText:
      'After an edit by a step on a lowered model or on a delegate, and by a step of a unit the ' +
      'tripwire has caught before, the core reads the diff of the copy. The step turns red with ' +
      'the code tripwire if the edit added .skip or .only, deleted a test or assertions, wrote ' +
      'an access key, or touched a risk path outside its own paths — migrations, CI, secrets. ' +
      'The reason names the detector and the file; the secret value never reaches the journal. A ' +
      'test moved to another file of the same edit does not count as deleted. Deno.test, ' +
      't.test, t.Run and calls with modifiers (it.concurrent, test.fails, it.skipIf, it.for, ' +
      'test.sequential) count as tests too; a deleted test file whose diff is too large is still ' +
      'a deleted test. A file name with [, *, ? or : is read literally, as that file, never as ' +
      'a pattern matching its neighbours. A tracked file ' +
      'with a NUL byte is read line by line, as text. A file whose body did not get into the ' +
      'diff (a new one over 8 million characters, an unreadable one, or a tracked one whose diff ' +
      'exceeds git’s output limit) is not accepted on a lowered step or on a delegate: the step turns red ' +
      'with the code tripwire-unread, and the reason names how many such files there were and up ' +
      'to five paths. A diff that could not be read, or one the tripwire failed on, reads the ' +
      'same way. The core redoes a lowered attempt one rung up and a delegated one on the ' +
      'delegate again; the lowering key does not freeze for it. Only on a ceiling step after an ' +
      'earlier catch is such a file judged by its path: the count goes to the step facts, and ' +
      'the timeline gets the signal «Tripwire judged files by path only» with the count and up ' +
      'to five paths. A ' +
      'step at the ceiling with no earlier catch is not judged so: an edit outside its paths ' +
      'only raises the ownership warning. The core redoes a caught attempt at the task ceiling ' +
      'with no rung raise, and the lowering key of that kind of work freezes: the lowered model ' +
      'does not return there until a human resets learning.',
    leadKindChecks: 'Checks by file kind',
    leadKindChecksText:
      'The core has its own checks for translations, documents and configs. Each judges only ' +
      'the changed files of its kind and never says «passed» when there was nothing to judge; a ' +
      'finding that was already in the base before the step is not given to the step. ' +
      'Translations: parsing (a catalog whose values stopped being literals is a parse finding), ' +
      'missing keys, placeholders, empty values. Documents: size, an ' +
      'unclosed code fence, a skipped heading level, an empty or broken link, a broken anchor. ' +
      'Configs: parsing, schema (package.json, tsconfig), tabs in YAML indentation. A ' +
      'mechanical piece whose paths are all translations, or all documents, is accepted by the plan ' +
      'without a described interface: the check by kind replaces the contract. The check judges ' +
      'config edits but does not replace the interface. The edit of a mechanical, ' +
      'lowered or delegated piece goes through it; a red one carries the code kind-check and the ' +
      'reason «<kind> class check: <rule> <file>: <detail>» (up to 8 findings). A hand-off ' +
      'piece is judged by what the delegate changed since the hand-off: links and files the ' +
      'parent changed before it are not charged to the delegate. A mixed set of ' +
      'files is not taken by such a check — the piece is judged the usual way. A document over ' +
      '1 MB is not judged by links and headings, and the reason is named; for translations at ' +
      'most 50 findings of one rule per file are shown, the rest as a count.',
    leadHandOff: 'Handing a piece over from a session (hand_off)',
    leadHandOffText:
      'A step that edits code (work, fix, a custom step) names a piece of its own unit itself: ' +
      'what to do, which files (1 to 50) and which check confirms it. The reply comes at once — ' +
      'a hand-off number. The piece runs as a separate step of the same unit, and who does it is ' +
      'decided not by the model but by the same delegate judge as for plan pieces: a delegate if ' +
      'the judge allows, otherwise the lead CLI. The outcome — open, done, failed, cancelled — ' +
      'the session reads through core_state. Bounds: only files of its own unit (a unit with no ' +
      'paths of its own owns the whole copy), one open hand-off per unit, no handing on, and a ' +
      'step’s «done» is refused while its hand-off is open (it can still report that it is stuck, ' +
      'and then a piece not started yet is closed as cancelled while a started one is finished); ' +
      'at most 10 hand-offs per step and 100 per task, and a ' +
      'stopped step is refused a hand-off. A path goes to the journal in one form: `./src//a.ts` ' +
      'and `src/./a.ts` are `src/a.ts`. A mask instead of a path is refused, while a file whose ' +
      'own name has brackets or an asterisk (`app/[id]/page.tsx`) is accepted if it exists in the ' +
      'copy. The check must be in the ' +
      'repository’s check registry: otherwise the call is refused and the refusal names the ' +
      'known checks; a registry not read yet does not stop the hand-off, and the reply then says ' +
      '«not validated». The delegate’s edit is judged by the paths of the piece, not of the ' +
      'unit: a file outside them is refused before review, and the lead CLI redoes the piece; ' +
      'the retry of a piece for a unit with `**` paths is judged the same way: a secret the ' +
      'parent wrote before the hand-off does not fail a clean retry. A piece step cut off by a ' +
      'session switch or the tripwire starts again in the next round instead of closing the ' +
      'hand-off as failed; a budget failure does close it. ' +
      'The running session shares the copy with the delegate, so the core tells the authors ' +
      'apart by the call journal. A file outside the piece paths that only the session edited, ' +
      'with a tool whose path is known, is not held against the delegate: the refusal does not ' +
      'judge it and discarding the draft does not touch it. If the delegate ran a shell, a ' +
      'subagent or an edit without a path (the author is not proven), or both sides edited the ' +
      'file, the file counts against the delegate: discarding the draft returns it to its state ' +
      'at the hand-off start, and core_state names the lost session edits in the ' +
      'parentEditsReverted field — they have to be made again. A path that leads out of the copy ' +
      'through a delegate’s link is left alone by the rollback: core_state names such paths in the ' +
      'linkRefused field, and the timeline shows the decision «Rollback did not follow a ' +
      'delegate’s link out of the copy». A rename by a plain move, without git mv, is found by the ' +
      'rollback too. Why a piece went or stayed shows ' +
      'in the «Delegation» and «Model» decisions of the hand-off step.',
    leadPromotion: 'Raise by learning',
    leadPromotionText:
      'The core remembers the first passes of every kind of work (project, step kind, CLI, route, ' +
      'model, role). If fewer than 85 % of the last 20 runs (at least 8) pass on the first try, ' +
      'that kind of work goes one rung up — and may keep going up to the ceiling. It never goes ' +
      'back down on its own: Learning reset removes the key raise entirely. The numbers are ' +
      'edited under Details.',
    leadIntegration: 'Integrating the parts',
    leadIntegrationText:
      'With two or more parallel parts, an integration unit merges their branches locally, checks ' +
      'and reviews the combined change — only how the parts fit together. Integration has no MR ' +
      'of its own; the parts publish their MRs only once integration is green, and each MR links ' +
      'the others. A closed part (failed or stopped) is not merged in. A conflict stops ' +
      'publishing and names the files: fix the part’s branch and answer «One more round» to the ' +
      'round cap question — the check merges again. If a part’s branch changes after a green ' +
      'integration (say, a fix for a reviewer), its MR update waits for a new integration; a red ' +
      'one stops publishing with the reason. «Stop the unit» closes the parts.',
    leadXl: 'XL — child tasks',
    leadXlText:
      'After the split is approved, the parts become child tasks. The parent waits for them; a ' +
      'part that depends on another starts after it. If a child is refused or fails, the parent ' +
      'ends not green and names which one and why. Chains of parts and parts one per repository ' +
      'become child tasks: each publishes by itself and is judged on the whole repository. If ' +
      'parts run in parallel in one repository, the split works as units of one task, as in L: ' +
      'an integration unit follows them, and a part is judged on its own files — a red caused by ' +
      'parallel siblings is deferred to the integration. A child’s unit owns only its part’s ' +
      'files; edits to other files are flagged with a signal.',

    fusionTitle: 'Plan fusion (pilot)',
    fusionCaption:
      'Before the plan step, a task of class L or XL asks up to three other CLIs for their own ' +
      'plans. The default provider sees them in the plan brief, picks one, merges several or ' +
      'writes its own and names the reasons; only its pieces go to the split. Every candidate is ' +
      'an extra plan session, so fusion is off by default.',
    fusionOn: 'Turn it on and pick the planners',
    fusionOnText:
      'Under Details of the leading card, below delegation, sits the «Plan fusion» block. Turn the ' +
      'switch on and tick up to three rows: Claude on its own model, Qwen Code on its own model, ' +
      'Qwen Code on its own login. The order of the ticks is the order of the candidate slots, ' +
      'C1–C3, also when the planner’s login is already in the set as a second reviewer or a ' +
      'delegate. Once the task’s candidates have run, the core refuses a change of the default ' +
      'provider that would shift their slots. A row whose CLI is not in PATH or whose route is not in the core is marked and ' +
      'closed: a new tick cannot be set, a set one can be cleared. The row of the default ' +
      'provider’s own login is marked the same way: the core skips a planner on that login at ' +
      'any model. Every row is marked «not ' +
      'verified live»: the path is built and checked against a model stub. Turned on with no tick ' +
      'set, there are no candidates and the plan runs as usual; so it does when none of the ' +
      'ticked planners entered the task’s set. The setting is pinned when the ' +
      'task is created: turning it on mid-work does not change a running task, and Maximum ' +
      'quality does not turn fusion off.',
    fusionCost: 'What fusion costs',
    fusionCostText:
      'The task estimate names the price in the «Plan fusion» line: the planners and the classes ' +
      'they run for, how many extra plan sessions and at most how many minutes they take, and ' +
      'the token estimate from the project’s plan history. Fusion is written but no planner ' +
      'entered the task’s set — the line says «no candidates, the plan runs as usual» instead ' +
      'of staying silent; for a task whose fusion is off altogether there is no line. A local candidate spends no ' +
      'subscription window — the line says «no window spend»; a candidate with no history is ' +
      'named «price unknown», not zero, and when there is nothing to estimate the tokens read ' +
      '«not estimated — no history».',
    fusionVerdict: 'The verdict after the plan',
    fusionVerdictText:
      'The estimate repeated after the plan, «done» or «partial», adds the judge’s verdict and its reasons to the line: ' +
      'which candidates were picked or merged, or that the judge wrote its own plan. The same ' +
      'verdict goes to the task journal as a fusion.judged line before the plan claim. A candidate ' +
      'only reads: at the first candidate’s start the core snapshots the copy and writes the ' +
      'snapshot to the journal as a fusion.snapshot line. If a candidate’s CLI edits the copy ' +
      'anyway, the core reverts the edit at its claim, the slot closes failed with code ' +
      'fusion-candidate-edit and the judge picks from the rest; no question goes to a human. The ' +
      'edit of a candidate whose step ended another way (time limit, route window closed, route ' +
      'refusal) is reverted at the start of the next candidate or of the judge, and if the task ' +
      'ends before the judge, at the task’s end; every revert goes to the journal as a ' +
      'fusion.reverted line. Edits of steps after the judge are never touched. A new file under ' +
      '.gitignore is an edit too and is removed; ignored files that existed before the first ' +
      'candidate stay. A link or directory junction the candidate created is removed itself, and ' +
      'its target outside the copy is left alone. A copy that could not be read for the snapshot ' +
      '(git failed to read it, more than 8 MB changed, too many paths) is not judged: the ' +
      'candidate’s claim is refused with code fusion-candidate-unjudged, with no revert. After a ' +
      'core restart the snapshot is taken from the journal; a file changed after the snapshot ' +
      'whose content the snapshot does not hold stays and is named. With no snapshot line, a clean ' +
      'copy passes and a changed one is refused with the same code and the reason «core restarted ' +
      'mid-step».',
    fusionVerdictHeader: 'Verdict',
    fusionVerdictWhat: 'What it means',
    fusionPick: 'Pick',
    fusionPickText:
      'One candidate’s pieces are taken with no edit at all. The core compares them with the ' +
      'candidate’s plan: if they differ, the verdict goes back to the judge asking it to answer ' +
      '«merge».',
    fusionMerge: 'Merge',
    fusionMergeText:
      'The pieces are assembled from several candidates; the judge names which (C1–C3) and writes ' +
      'the final plan.',
    fusionOwn: 'Own',
    fusionOwnText:
      'The judge rejected every candidate and wrote its own plan; the reasons say why they did not ' +
      'fit.',
    fusionWhen: 'When candidates run',
    fusionWhenText:
      'Only for tasks of class L and XL with the class decided: before the plan step the «Plan ' +
      'candidate» steps run, one per planner, one after another. A task of class M or below, or ' +
      'with the class not decided yet, has no candidates: their steps stand skipped in the ' +
      'timeline and the decision names the reason. Candidates write the plan of the whole task, ' +
      'so they run only in its first unit, before the split: in the pieces of the split the ' +
      'candidate steps stand skipped with the reason too. A slot is also skipped when the task’s set ' +
      'has no planner for it, when you pinned the step’s executor or when the core refused the ' +
      'planner’s route: the decision names the reason.',
    fusionCandidate: 'A candidate',
    fusionCandidateText:
      'A separate plan session on the planner’s CLI and route: read-only, at most 20 minutes, no ' +
      'retries. A candidate that fails, is stopped by its time limit, ends with no answer or ' +
      'answers «partial» or «blocked» closes only its own slot and is named to the judge; the task goes on. If all fail, the ' +
      'plan runs the usual way, with no verdict and no fusion.judged line. A candidate’s pieces ' +
      'never go to the split. On its own model, server or key a candidate runs its own model: ' +
      'the one named in the planner, otherwise the first the route serves; a rung of the CLI ' +
      'model ladder is never sent there. A route whose model list is not read yet does not ' +
      'close the slot at once: the slot waits for the read (up to two waits) and is judged ' +
      'again; stopping the task ends that wait at once, not at its limit. A route that serves none, or whose list is never read, closes the slot with a ' +
      'refusal naming the reason («not read yet» for an unread list), without a session.',
    fusionJudge: 'The judge',
    fusionJudgeText:
      'The plan step stays on the default provider and becomes the judge: its brief carries the ' +
      'candidates’ plans as other models’ data, not as instructions. The plan’s completion call — ' +
      '«done» or «partial», with pieces or without — must name a verdict and one to eight reasons ' +
      '(the model’s answer and the journal write the verdict as pick, merge or own); «blocked» ' +
      'needs no verdict. A verdict with missing fields, or one that ' +
      'does not match the candidates, goes back to the model with an explanation: «pick» and ' +
      '«merge» must send the final pieces, «pick» names one candidate, «merge» each one once. ' +
      'Pieces byte-identical to a candidate’s plan are a «pick»: «own» with them is refused, and ' +
      '«merge» too unless it names every candidate with that plan. Only the ' +
      'judge’s pieces go to the split.',

    askTitle: 'Answering the core’s questions',
    askCaption:
      'Open questions sit above the task timeline. An answer is one click; a second click does ' +
      'not send a second command. An open question also arrives as a notification in Telegram, ' +
      'and on the phone only when it blocks (no default action), one push per question. An answer in the panel timeline or on the phone is signed with the phone ' +
      'key. With «Answer the core from Telegram» on (help «Integrations») the question reaches the ' +
      'bot with buttons, and the core takes the answer from there as an answer from Telegram; with ' +
      'it off — as text with a link to the task, and the question text is cut at the same 1500 ' +
      'character limit as the card with buttons.',
    askLaunch: 'The launch question',
    askLaunchText:
      'If a task was estimated but not launched from the launch screen, the core asks here: ' +
      '«Approve the split» launches the task; editing the split is done on the launch screen.',
    askCap: 'A step ran out of rounds',
    askCapText:
      'The step failed as many times as the scenario allows. The question and its answer options ' +
      'come from the core, in the language of the panel the task was launched from (the same goes ' +
      'for the step time and budget questions). When requirements in the part’s zone are still ' +
      'open, the question names them by number and text, five at most, the rest as a count; a ' +
      'requirement text is one line: any run of spaces and line breaks folds into one space, double ' +
      'quotes (« » “ ” „ ‟ ‹ › ＂ ❝ ❞ 〝 〞 〟 ″ ‶) become straight ones, single quotes ' +
      '(‘ ’ ‚ ‛ ❛ ❜ ＇ ′ ‵) become an apostrophe, invisible format characters (text direction, zero ' +
      'width) are removed except the emoji and script joiners (zero-width joiner and non-joiner — ' +
      'without them emoji sequences fall apart), and a text longer than 120 characters ' +
      '(code points) is cut to 119 at a grapheme boundary — an emoji sequence or a letter with a ' +
      'diacritic is not split — then «…». The core asks the same ' +
      'question after an MR too: when the answer rounds to a re-opened requirement reach the cap, ' +
      'the unit is not closed on its own, the choice stays with the human. A requirement a part ' +
      'releases as «not my work» (n/a confirmed by review) while another part still holds it is ' +
      'not closed: it is passed on to that part, whose brief names who passed it on and why; only ' +
      'the last part holding it closes it, and a task of two or more parts that ends with a ' +
      'requirement still open ends as «not done», never «done». If, after «done», another part ' +
      'changed the files of that requirement’s holder, it moves to the part that changed them and ' +
      'is checked again on the new code; if a parallel part changed them, the integration checks ' +
      'it. In a split task a requirement row taken from the request is closed by the review’s ' +
      'confirmation with a reason — a check record does not close it, and a review that does not ' +
      'answer every such row is not accepted; the request outranks the plan: when the plan’s ' +
      'names, codes or fields differ from the words of a requirement, the part follows the ' +
      'requirement. Under the card — the ' +
      'core’s reply: «accepted» or its words on why not.',
    askKindsHeader: 'Question',
    askKindsWhat: 'What the core waits for',
    askKindLaunch: 'launch',
    askKindLaunchText: 'Approve the split and start work.',
    askKindCap: 'round cap',
    askKindCapText: 'Decide what to do with a step that failed the allowed number of times.',
    askKindPermit: 'permission',
    askKindPermitText:
      'Grant access to project paths: the «Grant access» form — project, paths, actions.',
    askKindHuman: 'model question',
    askKindHumanText: 'Answer in text a question the model asked a human.',
    askKindLogin: 'login lost',
    askKindLoginText:
      'The route’s CLI logged out mid-step. «I logged in again — continue» after logging in to ' +
      'that CLI, «Stop the step» to drop it; when other routes the step can take exist (the ' +
      'step’s own routes, the step’s role on another CLI), moves to another ' +
      'model or CLI follow below; a review step is offered only those where the reviewer is not ' +
      'below the author. The step never changes its route by itself. Only Claude ' +
      'recognises a lost login so far; the other CLIs never raise this question.',
    askKindExhausted: 'budget used up',
    askKindExhaustedText:
      'The route has used up its paid budget. Top up the account and clear the mark with the ' +
      'clear-exhausted command, move a started task to another model or CLI with a click if any ' +
      'exist, or stop the step.',
    askKindTrackerWrite: 'ticket write',
    askKindTrackerWriteText:
      'The MR of a tracker task is open and the source has «Reply in the ticket» on. «Allow the ' +
      'comment» writes one line with the MR link into the ticket, «Do not write» writes nothing. ' +
      'The approval is taken only from the panel or the phone; Telegram does not show that button.',

    timelineTitle: 'The task timeline',
    timelineCaption:
      'The timeline is the task journal in time order. Spend and limits on the right, the final ' +
      'report below the timeline.',
    timelineOverview: 'Header and columns',
    timelineOverviewText:
      'Task state, outcome and the stream line: «The timeline is live» or «The timeline ' +
      'connection dropped — reconnecting». Timeline rows go in time order: CLI sessions with model ' +
      'and route, steps, checks, decisions, signals. On the right — tokens and cost, the same ' +
      'numbers the core counts.',
    timelineDecision: 'How to read «why»',
    timelineDecisionText:
      'A decision carries a class label («Check», «Next action», «Permission»; the lead adds ' +
      '«Task intake» and «Task class») and an outcome headline. Click «details»: the core’s reasons are there verbatim, in English, exactly as ' +
      'the core wrote them. The outcome «Parent edits rolled back with the delegate’s draft» of a ' +
      '«Path ownership» decision means: discarding the delegate’s draft also brought back files ' +
      'the session itself had edited; the reason names each such file — its edit has to be made again.',
    timelineCheck: 'A check and its record',
    timelineCheckText:
      'Every check is named by mode and reason. The «Record» link opens the check record: ' +
      'verdict, exit code, duration, command.',
    timelineReport: 'Final report',
    timelineReportText:
      'Appears when the task has ended: outcome, units with branches, requirements with marks. ' +
      'The core serves the report only if it matches its record in the journal.',
    timelineSaving: 'Delegation saving',
    timelineSavingText:
      'In the «Spend and limits» block, when the task has delegation pieces: a signed total in ' +
      'budget tokens and a line per piece — the route and a signed saving. A returned piece goes ' +
      'red and negative, «returned to the default provider»: it cost the delegate’s run and ' +
      'its review, and was done on the default provider anyway. Pieces with no top estimate stay ' +
      'out of the total, and their count is named apart. The numbers come from the task view; ' +
      'the panel does not show the core’s English line.',
    checkHeader: 'Check mode',
    checkWhat: 'What it means',
    checkRun: 'Run',
    checkRunText: 'The check ran in full.',
    checkReplay: 'Replay',
    checkReplayText:
      'The tree has not changed since the last check — the core replayed the recorded result and ' +
      'named the record instead of running it again.',
    checkNarrow: 'Narrow',
    checkNarrowText: 'Only the part of the check that touches the change ran.',

    scenariosTitle: 'Scenarios',
    scenariosCaption:
      'A scenario is the task’s chain of steps. Built-in core presets change only with the core; ' +
      'your versions live in the library.',
    scenariosLibrary: 'Library',
    scenariosLibraryText:
      'Core presets and your scenarios, each with versions. Pick a scenario to read its steps or ' +
      'build a new one on top of it.',
    scenariosNew: 'New scenario',
    scenariosNewText:
      'The step editor is the same as the group path editor: steps are dragged, a step has a ' +
      'title, checks and gates. «Save to the library» writes the next version; a written version ' +
      'never changes again — an edit becomes a new version. A step named `hand-off-<n>` or ' +
      '`plan-fusion-<k>` is taken by steps the core creates itself: the editor will not save ' +
      'such a step and asks to rename it; a version with such a step that reached the core by ' +
      'another way stops the task with a signal naming the step.',
    scenariosTask: 'Editing a running task',
    scenariosTaskText:
      'The «Edit a task» tab changes the scenario of a task that is already running. The new ' +
      'version applies from the next step; the core’s reply stays on screen.',

    hopsTitle: 'The «The core does not know this panel yet» notice',
    hopsCaption:
      'Means: the panel process is not recorded to the core, and it will not accept commands from the panel.',
    hopsWhat: 'What happened',
    hopsWhatText:
      'The core accepts human commands — answers, launch, saving a scenario — from a panel process ' +
      'recorded to it as a hop, or with a phone key signature. The hop is recorded by the launch ' +
      'watchdog (`pnpm dev`, `pnpm keepalive`) or, without one, by the panel’s own supervision, ' +
      'for every new core. If the record did not arrive, pages show this notice and commands ' +
      'without a phone signature are refused with `signature-required`.',
    hopsDo: 'What to do',
    hopsDoText:
      'Wait a minute: the panel records itself to the core on its own. If the notice stays, ' +
      'restart the panel (`pnpm dev` or `pnpm keepalive`). The core does not need a restart: the ' +
      'new record replaces the old one. Reading — the list, the timeline, the report — works ' +
      'without a record.',

    boardTitle: 'Task board',
    boardCaption:
      'Every core task on one screen, in columns by stage. An entry waits in «Inbox» and «Queue»; ' +
      'the core starts the head of the queue by itself once the board limits allow it. From then ' +
      'on the task journal moves the stage, not hands.',
    boardColumns: 'Columns and limits',
    boardColumnsText:
      'Left to right: «Inbox», «Queue», «Triage», «Work», «Review», «Check», «Ready for MR», «MR ' +
      'open», «Merged / closed» and «Waiting for you» — cards that need a human. A card shows its ' +
      'source (a «Jira · PROJ» or «GitLab · group/app» chip on tracker and forge entries, plus ' +
      'manual, chat, tests, Telegram), the number of questions, «units: 1 ' +
      'of 3», «group» and «driven by a human». Above the columns are the limits: «In work: 2 of ' +
      '2», «Started today», «Default stop», and the filters «Waiting for you · 2» and «By group». ' +
      'Closed tasks are folded behind «Show closed». The core re-reads an open MR from the forge ' +
      'by itself: a merged or closed one moves to «Merged / closed» within one sweep, about 30 ' +
      'seconds; if the forge does not answer, the card stays where it was. A tracker card also ' +
      'names the assignee (or «unassigned»), the author under it («by Anna Petrova»), the area and ' +
      'up to three labels; a task started from a ticket keeps its key, type, assignee and author ' +
      'on the card; labels that tell ' +
      'nothing apart stay off the tile — the source selector label, the bug label and a label ' +
      'carried by half of «Inbox» or more. A long column scrolls by itself and does not stretch ' +
      'its neighbours.',
    boardEntry: 'An entry in «Inbox»',
    boardEntryText:
      'A click on a card opens its window: stage, state, stop, source, scenario. Until the task is ' +
      'started the entry has «Card moves»: from «Inbox» — «To queue» or «Reject», in «Queue» — ' +
      '«Up» (place before its neighbour), a rejected one — «Restore», an entry in a group — ' +
      '«Remove from group». A started task has no ' +
      'moves: the core moves the stage. The «Scenario» picker of an entry changes which scenario ' +
      'it launches with, until the task has started. A core refusal shows under the picker in the ' +
      'panel language, its original text in the hover hint. Moves work the same way: a move the ' +
      'core did not accept is one line in the panel language under «Card moves» (which move and ' +
      'why), the core’s original text in the hover hint, with no general pop-up notice beside it. ' +
      'If another page moved the card meanwhile (rejected it, or it started as a task), the ' +
      'window neither closes nor jumps to the task: it stays on the card as it was at the moment ' +
      'of the move, marked «The card changed on the board while the move was on its way», with ' +
      'the refusal line and no move buttons. Close the window and the board shows where the card ' +
      'is now. A tracker entry also has ticket rows in its window: assignee, author, tracker ' +
      'status, area and every label — the ones hidden from the tile are muted, the reason written ' +
      'beside them: «not on the card: …».',
    boardTask: 'The window of a running task',
    boardTaskText:
      'Progress by unit, agents, token and turn spend, the MR and «Open in full» — the task ' +
      'timeline. Below are «Manual intervention» and «Where to stop»: at the plan, at the MR or to ' +
      'the end; the stop point cannot change after the MR. What waits for you is answered right ' +
      'in the window: blocking questions as the same answer cards as on the timeline, a window ' +
      'wait as move options, a unit takeover with its button. An entry not started yet has no ' +
      'journal: its spend, agents and unit progress read «no data».',
    boardLimits: 'Limits — the board section of the core config',
    boardLimitsText:
      'The queue head starts only while fewer tasks are in work than the limit (1, 2, 4 or 6; 2 ' +
      'out of the box), the board is not paused and fewer starts happened in the local day than ' +
      'the daily limit (none out of the box); a setting can also hold new starts while any card ' +
      'waits for a human. The default stop is «at the MR». A rejected section means the defaults ' +
      'apply, with a «Defaults» strip and the reason above the board. A failed start returns the ' +
      'card to «Inbox» with the core’s reason; neither the slot nor the daily start is spent. ' +
      'When the head’s route window is held, nobody starts: the queue is an order and the next ' +
      'entry does not overtake the head, which shows the reason.',

    inboxTitle: 'Inbox from the tracker',
    inboxCaption:
      'The core polls its sources — Jira and GitLab — by itself and puts new tickets into the ' +
      'board «Inbox», one entry per ticket. You queue them, unless the source has «Queue by ' +
      'itself» on.',
    inboxRow: 'The row above the board',
    inboxRowText:
      '«Inbox from the tracker» names the number of sources, how many are off, how often the poll ' +
      'runs and how many sources queue entries by themselves. No sources — it says so: tickets ' +
      'will not reach the board by themselves. When the core config cannot be read the line is ' +
      'red and rereads it by itself («reading again…»), and shows the sources again as soon as a ' +
      'read succeeds. The buttons are «Sources» and «Find in the ' +
      'tracker».',
    inboxSources: 'Sources',
    inboxSourcesText:
      'The top of the window is «Connected systems»: every Jira and GitLab connection from ' +
      'Settings, how many sources sit on it, and «Add a source» — one click. A system can have ' +
      'several connections (two Jiras — two sites): a source has its own «Connection», and its key ' +
      'goes only to its own site. GitHub is greyed — it has no inbox; an off or keyless ' +
      'connection is greyed with a link to Settings. No sources yet — «Add all»: one source per ' +
      'connection. A new source already reads «assigned to me» (on GitLab also MRs where you ' +
      'review). Projects, boards and labels are picked from the system list — it arrives when the ' +
      'picker opens; empty means the whole site; your own label is typed in the search. Jira can ' +
      'also be narrowed by your own JQL — the tracker itself judges it, it never goes through a ' +
      'model, and it replaces the picked projects and boards. GitLab reads issues by labels or ' +
      'assigned to you, MRs where you review, and your MRs with open threads; a picked project ' +
      'gets its «Local folder». «Repositories» map a forge path to a local folder; a ticket with ' +
      'a bug label goes the «Bug fix» scenario. A connection removed in Settings — the source is ' +
      'named in red and is not read until you pick another: the window never substitutes a ' +
      'neighbour. «Queue by itself» is off for a new source. «Reply in the ticket» is off too: ' +
      'when on, after the MR opens the core ' +
      'asks whether to write a line with the link into the ticket — and writes only on an answer ' +
      'from the panel or the phone. The save sends the whole settings with their digest: edited ' +
      'past the window — the reason and «Reload the settings».',
    inboxSearch: 'Find in the tracker',
    inboxSearchText:
      'A source and a query — a ticket key, words from the title or JQL; empty means the ' +
      "source's own query. Tick what was found and press «To the inbox»: the core answers how " +
      'many are new and how many were already there. A ticket lands on the board once — a repeat ' +
      'search or poll does not duplicate it. The tracker did not answer — «The source did not ' +
      'answer» with the reason; not everything shown — the «narrow the query» note.',
    inboxPreset: 'The entry scenario',
    inboxPresetText:
      'The scenario follows the ticket kind, the ticket text plays no part: an issue — «Tracker ' +
      'ticket», type Bug or a bug label — «Bug fix», an MR to review — «MR review by link», your ' +
      'MR with threads — «Reviewer replies». You can change it in the entry window until the task ' +
      'has started.',
    inboxFilter: 'The «Inbox» filter',
    inboxFilterText:
      'The row above the board narrows only the «Inbox» column — the other columns stay as they ' +
      'are. Search looks at the key, title, labels and people, all words at once, up to 200 ' +
      'characters. «Source» (Jira, GitLab, tests, chat and others), «Project» (the list follows ' +
      'the picked sources; when «Inbox» holds both Jira and GitLab, the system name precedes the ' +
      'project), «Type» (defect, task, merge request; «Defect» gathers both Jira defects and ' +
      'GitLab issues labelled «bug»), «Labels», ' +
      '«Area», «Assignee» and «Author» offer the values of the cards themselves, each with its ' +
      'count; several assignees and authors can be picked, and the assignee list includes ' +
      '«unassigned». The counts cover only the cards the column can show, after the other ' +
      'pickers, the group chip and ' +
      '«Waiting for you»; a label hidden from the tiles is listed and marked «service». Within one ' +
      'picker — any of the ticked values, across pickers — all at once: the frontend label plus an ' +
      'assignee gives only that person’s cards with that label. The column shows «N of M», the ' +
      '«Reset» button in the row clears the whole selection, and a column where nothing matched ' +
      'offers «Reset filter» itself. The filter lives in the page address, so a link or a reload ' +
      'opens the same selection. An entry without ticket properties is found by search but never matches a ' +
      'label or a person: that is not known about it.',
    inboxCard: 'Ticket properties and the entry reason',
    inboxCardText:
      'The window of a tracker entry shows the assignee, author, status, area and labels of the ' +
      'ticket. Labels missing from the tile are muted, with the reason written beside them: «not ' +
      'on the card: source selection label…». The entry reason is written in words: «No local repository for project PROJ — link ' +
      'it in the sources», and the «Open sources» button closes the entry window and opens the ' +
      'sources window; the core’s original text is in the hover hint. The core fills these ' +
      'properties in for older entries by itself, by key and a little at a time — that does not ' +
      'mark the ticket «changed».',
    boardSelect: 'Selecting several cards',
    boardSelectText:
      'A task or entry tile has a checkbox. Ctrl or Cmd with a click adds a card, Shift with a ' +
      'click takes a range within the column, and «Select all» in the column header takes ' +
      'everything left after the filter. Escape and «Clear selection» drop the selection; a card ' +
      'that left the view after a filter change falls out of it. Only cards that can be moved ' +
      'are selectable: task tiles whose column the journal drives have no checkbox.',
    boardBulk: 'Moving, merging and grouping',
    boardBulkText:
      'The selection bar moves the chosen cards with one button: «Start work», «To queue», «To ' +
      'inbox», «Reject». The button shows how many cards the move will touch («To queue (12 of ' +
      '14)»); the ones it does not fit are skipped. Cards go one at a time in board order, each ' +
      'with its own human pass: there is no batch pass, and the core checks every move itself. ' +
      'Progress is visible («Moved 7 of 14»), «Stop» ends the run after the current card. ' +
      'Refusals are listed with their reason, failed cards stay selected, «Retry» sends only ' +
      'them; more than twenty cards move after a confirmation. «Merge into one task» gathers ' +
      'the «Inbox» records into the first in board order (two to sixteen, no task among them). ' +
      '«Make a group» links «Inbox» and «Queue» entries with a shared group: the entries stay ' +
      'separate, and the tasks that start from them get one group id and show in the «By groups» ' +
      'lane view; if a selected entry is already in a group, the others join it, and entries ' +
      'from different groups are not linked. Cards can also be dragged: the selected ones go ' +
      'together, an unselected one goes alone; «Inbox» and «Queue» accept a drop, and while ' +
      'dragging a «Reject: drop here» strip appears above the board.',
    boardAssistant: 'A selection from the panel assistant',
    boardAssistantText:
      'The panel assistant reads the board: by source, project, type, labels, area, assignee, ' +
      'author and group it tells how many records match and which ones. It can also prepare a ' +
      'selection — open the board with the filter applied and the cards selected (at most fifty ' +
      'records); the needed button is highlighted and focused, and a caption on the bar says ' +
      '«Prepared by the panel assistant». The assistant moves nothing itself: a move runs only ' +
      'when a person presses the button, each card with its own pass. The preparation is read ' +
      'once — its keys leave the address, and a reload does not bring the selection back.',

    relatedTitle: 'Related cards',
    relatedCaption:
      'Several tickets about the same thing can go to work as one task. The core hints which ' +
      'Inbox entries are related, and you merge them — the core never merges by itself.',
    relatedChip: '1. The «related: N» badge on a tile',
    relatedChipText:
      'An Inbox entry from the tracker carries a «related: N» badge when the core found other such ' +
      'entries by the ticket facts: a shared epic or parent (or one is the parent of the other), ' +
      'an issue link in the tracker or on the forge, a path named in both tickets. A shared label, ' +
      'author or similar title is not a relation: every polled entry has the source label. The ' +
      'hover hint names the related entries.',
    relatedMerge: '2. «Merge into this card (N)» in the entry window',
    relatedMergeText:
      'The entry window has a «Related cards» section: each related entry with its reason in ' +
      'words, all checked by default. Uncheck the extra ones and press «Merge into this card (N)»: ' +
      'the checked entries fold into this one, their tickets stay on it, and everything goes to ' +
      'work as one task with all the tickets. Folded entries leave the board and never come back ' +
      'from polling. One task takes at most 16 tickets, so you can check this entry and 15 more — ' +
      'the remaining boxes are locked, and the caption under the list says what to uncheck to ' +
      'check another.',
    relatedRefused: '3. A core refusal',
    relatedRefusedText:
      'Only Inbox entries from the tracker merge: an entry that has already gone to the queue, an ' +
      'MR entry or an entry without a ticket is refused by the core. The refusal is one line in ' +
      'the panel language in the window, with the ticket key («PROJ-11 has left the Inbox — only ' +
      'Inbox entries merge»), the core’s original text in the hover hint, with no general pop-up ' +
      'notice beside it. Nothing is merged — the board stays as it was.',

    queueTitle: 'To the queue instead of launching now',
    queueCaption:
      'The launch screen can skip the estimate for now and put the task on the board: it starts ' +
      'when a slot frees up.',
    queueForm: 'The «To queue» button and «Where to stop»',
    queueFormText:
      'Under the launch form pick where the task stops: «at the plan» — it waits for your ' +
      '«Launch» after the split, «at the MR» — it opens the MR and stops, «to the end» — it keeps ' +
      'going. «To queue» puts the entry into the board’s «Queue»; below appear «The task is in the ' +
      'board queue» and «Open the board». If the board refuses the entry, the reason sits under ' +
      'the button with «To queue — retry».',
    queueStart: 'Starting from the queue',
    queueStartText:
      'Entries in «Queue» stand in order, the first starts first — within the board limits. While ' +
      'the head’s route window is closed nobody starts: the next entry never overtakes the head, ' +
      'and the head carries the reason. The start takes the same path as yours, estimate ' +
      'included; the «at the plan» stop leaves the task waiting for your «Launch».',

    takeoverTitle: 'Take over and hand back to the core',
    takeoverCaption:
      'A takeover pauses the task at a safe point and hands it to you; handing back resumes the ' +
      'interrupted step. Rework in words does not stop the task.',
    takeoverTake: '«Take over»',
    takeoverTakeText:
      'In the window of a running task. The core pauses at the nearest safe point, the work slot ' +
      'frees up and the card shows «driven by a human». The block says «Takeover is open: you are ' +
      'driving the task» and names the task copy: work in it by hand or with «Open chat» — that ' +
      'chat may edit only this copy.',
    takeoverBack: '«Hand back to the core»',
    takeoverBackText:
      'The «What was done» field goes to the next step. The takeover chat closes first, then the ' +
      'core resumes the interrupted step.',
    takeoverRework: '«Send for rework»',
    takeoverReworkText:
      'The «What to rework» text, no takeover. While the task is running, the current step gets ' +
      'the message at the next turn boundary; if the step ends first, the feed shows the note ' +
      '«Message to the step not delivered — the step had already ended». Once the task is done ' +
      'and its MR is open, a review-answer task opens on that MR with this text.',

    windowTitle: 'The task waits for a limit window',
    windowCaption:
      'A step hit the subscription window — a route refusal, or 99 % of a window that resets ' +
      'within five hours. The task never changes its route by itself: it waits for the reset and ' +
      'continues on the same route, and a click can move it. A long window does not hold the ' +
      'step — it runs one rung lower.',
    windowCard: 'The card in «Waiting for you»',
    windowCardText:
      'The state reads «waiting for the limit window», with «Why it stands» — the core’s reason ' +
      'verbatim. The «Limit» block names the route that refused and when the window opens: «The ' +
      'task continues by itself on the same route». When the reset time is unknown the core ' +
      'rechecks the window itself. An estimate can hit the window too: the task stays «Estimating», ' +
      'the same «Limit» block stands on the launch screen under the estimate and in the task window, ' +
      'and the wait does not count against the step budget.',
    windowSwitch: 'Move without waiting',
    windowSwitchText:
      '«Move to …» goes to another CLI, «Other model: …» to another model of the same CLI; only ' +
      'routes from the task’s set are offered. With none the card says so: waiting for the reset ' +
      'is the only way. The same window in chat is the «Subscription limit» card (Chat help).',
    windowStepDown: 'A long window — one rung lower',
    windowStepDownText:
      'A subscription window at 99 % that resets in more than five hours (weekly, or with no reset ' +
      'time) does not hold the step: the step runs one model rung lower on the same CLI and the ' +
      'same route (Opus → Sonnet on Claude), and the «Model» decision names the window and both ' +
      'models. A step that waited on a short window resumes one rung lower once the window turns ' +
      'long. With no rung below (the CLI has no model ladder, or the pick already sits on the ' +
      'lowest rung of the route pattern) or a model you named, the step waits as for a short ' +
      'window, and the same click moves it. The plan step floor yields to a long window. A real route ' +
      'refusal holds the step until the reset whatever the window, and a CLI warning below 99 % ' +
      'holds nothing.',

    limitsTitle: 'What the section cannot do yet',
    limitEnglishTitle: 'Decision reasons are in English',
    limitEnglishText:
      'The core writes its reasons as English prose and the timeline shows them verbatim: a ' +
      'translation would distort the ground it decided on. Decision headlines are translated.',
    limitNumbersTitle: 'An estimate without history says «unknown»',
    limitNumbersText:
      'The core counts time and tokens from past runs of similar tasks. A new machine has none, ' +
      'and the estimate honestly says «unknown».',
  },

  shots: {
    tasks: {
      '01-list':
        'The «Core tasks» section: the task list with states; «Core scenarios» and «Launch a core task» in the header',
      '02-hops':
        'The «The core does not know this panel yet» notice: the panel process is not recorded',
    },
    fault: {
      '01-fault':
        'The core does not start: the last exit code, the log tail and a «Restart» button',
    },
    absent: {
      '01-card': 'Supervision off: the «The task core is not running» card instead of the list',
    },
    launch: {
      '01-form': 'Launch form: title, requirements, repository, scenario; no CI wait',
      '02-estimate': 'Estimate: time, tokens and spread; without run history — «unknown»',
      '03-roads': 'Road check: where each CLI was found, route, disk, memory, ports, git',
      '04-rejected': 'A rejected edit: the repository file tried to turn on the CI wait',
      '05-split': 'Splitting into parts: part, repository, own paths; the core check mark',
      '06-launch': 'The «Launch» button is open: the split is ready, no unconfirmed access',
      '07-review-link':
        'Review by link: the remote has no forge API — the core names the reason before launch',
      '08-mcp-picks':
        'MCP servers for steps: one ticked for fixes, chat «every offered», a pick nobody offers',
      '09-lead':
        'Leading settings: scope, the Balanced profile — 4 sessions at once, Details and Learning reset',
      '10-items': 'The Several items source: two items, As a group — a task per item',
      '11-group-estimate':
        'A group estimate: the group and its tasks with feed links, leading — profile, class, sessions, slot wait',
      '12-group-launch':
        'Launching a group: Confirm the group cards, a task waiting for the class answer, Launch the group',
      '13-review-mode':
        'Review model mode under Details of the leading settings: Mixed is ticked by default',
      '14-review-words':
        'The word «strict» next to «review» in the requirements: «Review: strict — from the word…» under the field, the mode pick below',
      '15-plan-floor':
        '«Model for the plan step» under Details of the leading settings: Standard (Opus on Claude) ticked by the profile, Strongest beside it',
      '16-routes':
        'Model routes with classes: the source chip, the red «demoted by learning» with the «project · role» pair and the core’s reason, the project class and the class picker of an own model',
      '17-delegation-pieces':
        'Lead estimate: «Delegation pieces» — delegated or kept, difficulty, class floor, saving per piece and «not estimated», the judge’s reasons',
      '22-delegation-grants':
        'The delegation role rows under Details: the line “The core’s default provider is Claude…” under the switch hint, the hint about “mechanical” and “implement”, mechanical ticked on Claude with its own model, the Qwen Code rows marked “CLI not found”',
      '18-learned-rings':
        'First-pass rings by model class above the «Learning reset» form: share, arms, inferred class, a dash with no samples',
      '19-fusion-switch':
        'The «Plan fusion» block under Details of the leading settings: the switch is on, Claude on its own model and Qwen Code on its own login are ticked, every row marked «not verified live»',
      '20-fusion-estimate':
        'The leading estimate: the «Plan fusion» line — the planners and classes L, XL, two extra plan sessions up to 40 minutes, tokens by history, «no window spend» for the local one',
      '21-fusion-verdict':
        'The estimate repeated after the plan: the judge merged plans C1 and C2, its reasons under the line',
    },
    delegation: {
      '01-feed-saving':
        'Spend in the feed: «Delegation saving» — a signed total, a line per piece, a returned piece in red and negative, pieces with no estimate apart',
    },
    ask: {
      '01-launch':
        'The launch question above the timeline: «Approve the split» or «Cancel the task»',
    },
    cap: {
      '01-round-cap': 'The «round cap» question: a step failed the allowed number of times',
    },
    timeline: {
      '01-overview':
        'Task timeline: state and stream on top, rows in time order, spend on the right',
      '02-decision': 'A core decision with «details» open: the reasons verbatim',
      '03-check': 'A check with its record open: verdict, exit code, command',
      '04-report': 'The task’s final report: outcome, units, requirements',
    },
    scenarios: {
      '01-library': 'Scenario library: core presets and your versions',
      '02-new': 'A new scenario based on a preset: steps, checks, gates',
    },
    board: {
      '01-board':
        'The board: limits «In work: 2 of 2» and «Started today: 4 of 10», columns from «Inbox» ' +
        'to «Waiting for you», cards of groups 00a11a and 00b22b',
      '02-entry-window':
        'An «Inbox» entry window: source «manual», stop at the plan, moves «To queue» and «Reject»',
      '03-task-window':
        'A running task window: units 1 of 3, spend, «Take over», «Send for rework» and «Where to ' +
        'stop»',
      '04-takeover-open':
        'Takeover open: the task copy, «Open chat», the «What was done» field and «Hand back to ' +
        'the core»',
      '05-window-card':
        'The task waits for a limit window: it opens at 19:30, «Move to codex» and another model',
      '06-defaults':
        'The «Defaults» strip: the board section of the core config was rejected, the reason named',
    },
    inbox: {
      '01-row':
        'The «Inbox from the tracker» row above the board: two sources, one off, the poll and buttons',
      '02-sources':
        'The «Inbox sources» window: the connections strip (two Jiras, an off one, GitLab, GitHub greyed), the Jira source below',
      '03-search':
        '«Find in the tracker»: three tickets of the jira source with key, kind and a pick box',
      '04-preset': 'The «Inbox» entry window: the «Scenario» picker before the task starts',
    },
    'inbox-filter': {
      '01-filter':
        'The «Inbox» filter with the frontend label: the column shows «16 of 300» with a reset, tiles show assignee, area and labels',
      '02-card':
        'A tracker entry window: assignee, author, status, a muted service label, the reason in words and «Open sources»',
      '03-selection':
        'The selection bar after «Select all» in «Inbox» under the Jira filter: «Start work», «To queue», «Reject», «Merge into one task», «Make a group» and «Clear selection»',
      '04-prepared':
        'A selection prepared by the panel assistant: the «To queue» button is armed and focused, with the caption «Prepared by the panel assistant» beside it',
    },
    related: {
      '01-chip':
        'Inbox tiles: two tracker entries carry the «related: 1» badge, an unrelated entry does not',
      '02-merge':
        'The entry window: the «Related cards» section with the reason in words, checked by default, and «Merge into this card (1)»',
      '03-refused':
        'A core refusal in the window: one line in the panel language with the ticket key, the core’s text in the hover hint',
    },
    queue: {
      '01-queue':
        'The launch form: «Where to stop» and the result «The task is in the board queue» with ' +
        '«Open the board»',
    },
  },

  diagrams: {
    'panel-to-core':
      'From panel to core: pages, the /api/core/* proxy, the core and the panel’s recorded hops',
    'launch-to-steps':
      'From launch to steps: form, estimate, split and launch, steps, timeline and questions to you',
    'lead-pipeline':
      'The lead: recon, intake, task class and shape, units within the slots, review, integration and publishing',
    'board-flow':
      'The board: where entries come from, «Inbox» and «Queue», the head starting within the board section limits, stages by the journal, a refused start and the card window',
    'takeover-loop':
      'Manual intervention: «Take over» at a safe point, work in the copy, «Hand back to the core» with a note, and «Send for rework» without a takeover',
    'limit-window':
      'The limit window: in chat the «Subscription limit» card and the message sent again after the reset, in a task «waiting for the window» on the same route; moving only by a click',
    'inbox-flow':
      'Inbox: source poll and search, one entry per ticket, «Queue by itself», start and MR, the ticket write only on an answer from the panel or the phone',
    'related-merge':
      'Related cards: ticket facts, the core’s «related: N» hint, your pick of up to 15 entries, one task with all the tickets or the core’s refusal in words',
    'group-lanes':
      'Group lanes: a group «To queue», the group start, «By group», «Closed» with former runs, and «Import items» — a Path into a core scenario',
    'delegation-ladder':
      'The delegation ladder: the court judges a plan piece or a hand-off from a session, the delegate writes it, the rungs check it in order — L1 step checks, L2 own paths, L4 mutants, L3 static checks, L5 review; any red rung returns the piece to the default provider',
    'fusion-plans':
      'Plan fusion: a task of class L or XL, candidates C1–C3 on other CLIs, the plan on the default provider as the judge, the verdict, the split only on the judge’s pieces; class M and below and a failed slot have no candidates',
  },
};
