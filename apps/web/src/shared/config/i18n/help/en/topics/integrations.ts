import type { integrationsRu } from '../../ru/topics/integrations';

/** Типизирован по русскому разделу: забыть ключ при переводе не получится. */
export const integrationsEn: typeof integrationsRu = {
  topic: {
    title: 'Integrations',
    summary:
      'Jira, Confluence, GitLab, GitHub, Telegram, Zephyr, Xray, Test IT, CI reports and a webhook — each on its own card',
    lead:
      'The panel can already run tests, but everything it produced stayed on this ' +
      'machine: defects needed gh or glab on PATH, reports were files, and requirements ' +
      'lived in a Confluence neither the human nor the agent could see from here. ' +
      'Integrations give the panel ONE credential per external system — and the human in ' +
      'the interface and the agent over MCP then work through the same code path.',

    whyOne: 'One credential per system',
    whyOneText:
      "The token is entered once, on the integration card. From then on both the panel buttons and the agent use it — but the agent gets not the token but the panel's own MCP server, which goes outside on its behalf. What is already connected to the agent as an MCP server is carried over with “Find already connected” — no URL or key typed twice.",
    whyBoth: 'Cloud and self-hosted alike',
    whyBothText:
      'Which Atlassian is on the other end the panel finds out with a live check and remembers: cloud uses Basic with email and token, Server/DC uses Bearer, and their API paths differ. There is nothing to choose by hand. Jira and Confluence are two integrations, each with its own URL and key: on an own installation they are separate applications and each issues its own token. Cloud has one key per site — it goes into both cards.',
    whyExtra: 'A second site of the same system',
    whyExtraText:
      'Jira, Confluence, GitLab and GitHub cards end with «Other connections»: a second site or instance with its own name, address and key. Each key goes only to its own site. The name for sources (latin letters from the name) is fixed once saved — an inbox source finds its connection by it in the «Sources» window. Removing warns how many sources on the connection stop reading.',
    whySecret: 'The secret is never shown and never forwarded',
    whySecretText:
      'The token is stored encrypted on this machine. What leaves it — in a response, a ' +
      'log or an MCP config — is only a mask like abc…4f21, enough for the owner to ' +
      'recognise their key without seeing it.',

    stepsTitle: 'How to connect',
    stepsCaption:
      'The Integrations tab in settings: only set-up integrations are listed, the rest are under “Add integration”.',
    step1: 'Fill in the address and account details',
    step1Text:
      'Choose a system in “Add integration” or carry it over with “Find already connected”. For Jira and Confluence it is the site URL and email (for cloud), for GitLab and GitHub the installation URL and repository, for Telegram the chat id. A required field left empty is named under the card, and the integration cannot be enabled before it is filled.',
    step2: 'Paste the token and save',
    step2Text:
      'The token field is always empty: the server never hands the value back. Empty is ' +
      'what it sends, and that means “keep the current one”. Replace a key by typing a ' +
      'new one; drop it with “Forget the key” (which also switches the card off).',
    step3: 'Press “Check connection”',
    step3Text:
      'The only honest answer to “does it work”: the settings can be perfect while the ' +
      'token has already been revoked. The result stays in the card — who you are signed ' +
      'in as, cloud or self-hosted, and when it was checked.',
    step4: 'Attach a project',
    step4Text:
      'The Testing section and the project card carry an “Attach” button: a Jira issue, ' +
      'the Confluence page with the requirements, the project new defects go into. This ' +
      'is exactly what reaches the agent as a line in its task — it cannot know it itself.',

    cardsTitle: 'Ten integrations',
    cardsCaption:
      'Each system is its own card with its own key; a disabled one gets in the way of nothing.',
    cardsHeader: 'Integration',
    cardsWhat: 'What it gives',
    cardJira: 'Jira',
    cardJiraText:
      'Issue search, defects for failed cases, comments, issues without cases in the coverage matrix; an inbox source of the core board.',
    cardConfluence: 'Confluence',
    cardConfluenceText:
      "Searching and reading requirement pages, publishing a run report as a page. Its own URL and key, not Jira's.",
    cardGitlab: 'GitLab',
    cardGitlabText:
      'Without glab installed: a defect, a comment, linking an MR to a run; issues and MRs as an inbox source of the core board. An own installation — by its URL.',
    cardGithub: 'GitHub',
    cardGithubText:
      'Without gh installed: a defect, a comment, linking a pull request to a run. With both forges connected the right one is picked by the link or by the project origin. GitHub is never an inbox source of the core board.',
    cardTelegram: 'Telegram',
    cardTelegramText:
      'A message when a task is closed or the agent waits for a decision, a run fails, ' +
      'asks for permission, asks a question, or a test fails; none for intermediate ' +
      'stops. Connected in two steps: the bot token and /start in the chat with the bot. ' +
      'The switch turns everything off; sending never delays the work itself. With the task ' +
      'core — questions with buttons, task notices, /task and quiet hours.',
    cardWebhook: 'Webhook',
    cardWebhookText:
      'The same events at an address of your own: one POST with JSON. It covers Slack, ' +
      'Mattermost, an on-call bot and an internal bus at once — the panel needs to know ' +
      'none of them. With a secret set, the body is signed.',
    cardZephyr: 'Zephyr Scale',
    cardZephyrText:
      'Pull cases into a panel group and push a run as a cycle. Pushing the same run again lands in the same cycle instead of opening a second one — even if the previous push broke off halfway.',
    cardXray: 'Xray',
    cardXrayText:
      'The same for Xray: the key is the client id and client secret in one line separated by a colon.',
    cardTestit: 'Test IT',
    cardTestitText:
      'The same for Test IT. Its URL is its own — a company installation, not a cloud — and it is required: without it the card can be neither enabled nor saved enabled. The source of truth for cases stays there, not in the panel.',
    cardCi: 'CI',
    cardCiText:
      'The last build’s report is fetched by token and goes into the same results import ' +
      'as a file picked by hand.',

    linksTitle: 'What an attachment holds',
    linksCaption:
      'The project has one, and every test group has its own on top: the “Payments” set ' +
      'is tracked in one epic, “Profile” in another.',
    fieldIssue: 'The issue or epic the work belongs to. Shown as a link.',
    fieldProject: 'The Jira project NEW defects are filed into.',
    fieldPage: 'A Confluence page: both the requirements and the place for the report.',
    fieldRepo: 'The forge repository, when it cannot be derived from the project origin.',
    fieldPin:
      'The connection to take the issue, project, page and forge from — the Connection choice in ' +
      'the attachment dialog, shown when one system has two sites. Empty — the site is picked by ' +
      'the link, otherwise the first connection. A pinned connection removed in Settings is ' +
      'marked and refused, a neighbouring site is never substituted; changing the site clears ' +
      'the issue, project and page of the previous one.',
    fieldNote: 'A human note: what exactly lives here.',

    testsTitle: 'What appears in Testing',
    testsCaption: 'An attached project changes six places in the Testing section.',
    testsDefect: 'Choosing a defect target',
    testsDefectText:
      'In the defect window the list of targets comes from the server: Jira, GitLab and GitHub by token, gh, glab. With no target at all the draft is still built and can be copied with a button.',
    testsDefectState: 'What became of a filed defect',
    testsDefectStateText:
      'The “Check defects” button asks the tracker whether the issues attached to red ' +
      'cases are closed and shows the “recheck” list. The case status does not change: ' +
      'the tracker answers “was it fixed”, not “does it work”.',
    testsCoverage: 'Requirements in the coverage matrix',
    testsCoverageText:
      'A connected Jira brings issues nobody linked a case to into the matrix — the real ' +
      'holes. Without it only what is already linked is visible: requirements from case ' +
      'links are enough for “what is tested”, never for “what is untested at all”.',
    testsPublish: 'Publishing a report',
    testsPublishText:
      'Inside an expanded run record: pick the system and press. Where exactly to write ' +
      'is decided by the attachment, and the answer carries the address — so you can see ' +
      'whether a page was updated or a new one created.',
    testsPdf: 'A run as PDF',
    testsPdfText:
      'Next to md and csv. It is rendered by a browser found on this machine; with no ' +
      'browser the panel answers with an honest refusal naming what to install, rather ' +
      'than a broken file.',
    testsBaseline: 'Comparing against a baseline',
    testsBaselineText:
      'A result with screenshots carries a compare button: before, after and the diff ' +
      'side by side. A baseline is only ever accepted by hand — accepting automatically ' +
      'turns the comparison into its own absence.',

    filesTitle: 'Exact paths',
    filesCaption:
      'Settings are visible, the secret is not; everything about cases lives in the ' +
      'tested project itself.',
    filePanelTitle: 'The panel',
    fileSettings: 'Integration settings and attachments',
    fileToken: 'Tokens (encrypted)',
    fileProjectTitle: 'The tested project',
    fileBaselines: 'Baseline screenshots',
    fileAttachments: 'Run screenshots',

    noteTokenTitle: 'The token never leaves',
    noteTokenText:
      'Not in an API response, not in a log, not in a prompt, not in an MCP config. The ' +
      'agent reaches Jira through the panel’s own MCP server, and that server through the ' +
      'panel’s own API; the key itself is never handed to the CLI process.',
    noteWritesTitle: 'The agent writes outward on its own through MCP',
    noteWritesText:
      'Reads are free: searching issues, reading a page. An agent with Atlassian MCP ' +
      'connected is allowed four writes — create a Jira issue, comment on an issue, create ' +
      'a Confluence page and overwrite the body of an existing one. The last two are held ' +
      'back only by the tool description (“only when the human asks directly”), not by the ' +
      'panel: the server cannot tell an agent call from a button press. The agent has no ' +
      'issue transition. Nothing is ever deleted. With two sites every tool takes an optional ' +
      'connection: jira_connections lists the Jira and Confluence sites (id, name, host, no ' +
      'token mask), qa_links shows the connection pinned to the project; without it the first ' +
      'connected site is used, and a named site that is gone is refused, never swapped.',
    noteOfflineTitle: 'A dead integration stops nothing',
    noteOfflineText:
      'Every outward request waits at most 15 seconds; there is one retry, and only when ' +
      'the service answered 429, 502 or 503 — a dropped connection is not retried. No answer is a state ' +
      'of the card with a human reason, not a crash: neither a test run, nor a ' +
      'conversation, nor the panel’s startup suffers for it.',
    noteMcpTitle: 'The MCP server is registered by hand',
    noteMcpText:
      "The button on the Jira or Confluence card adds the server like any other, with a connection check — into the MCP configuration of the ACTIVE CLI, not always Claude Code. One server serves both systems. For a CLI with no MCP section at all the button refuses and names it: writing into someone else's file would look like success while the agent got no tool. After that the panel enables the server itself when a run starts in a project with attachments, but never disables anything — disabling stays with you.",
    noteSignatureTitle: 'The webhook signature',
    noteSignatureText:
      'With a secret set, X-AgentDeck-Signature carries an HMAC-SHA256 of the body in ' +
      'hex: the receiver verifies exactly what arrived. The same HMAC also goes in a ' +
      'second header under the product’s former name, so a receiver set up before the ' +
      'rename keeps verifying without edits. With no secret we send unsigned — ' +
      'an internal bus usually expects nothing else, and demanding a key where there is ' +
      'none to be had means turning notifications off altogether.',

    guideTitle: 'What this document holds',
    guideText:
      'A map of who calls whom; two paths by entry point — for outside context (Jira, Confluence, GitLab, carrying over what is already connected) and for notifications (webhook); Telegram from zero — why, connecting, what the messages look like; if the agent has its own bridge to Telegram; what the tab is NOT; what it writes to disk; tables of integrations, attachments and refusals.',

    wireMapTitle: 'Who calls whom',
    wireMapCaption:
      'Three different directions share one tab, and confusing them is expensive: the ' +
      'panel fetches context itself, hands results over on a button, and pushes ' +
      'notifications as events.',
    pathTextTitle: 'The same path in words',
    pathTextText:
      'It is the panel’s SERVER that goes outside, not the browser and not the agent: the ' +
      'token never leaves the encrypted store and reaches neither a prompt nor a CLI ' +
      'config. The agent gets access to Jira and Confluence only through the separate ' +
      '“Connect Atlassian MCP” button — and then travels through the panel’s proxy, still ' +
      'holding no key. Notifications run the other way: the panel itself POSTs to your ' +
      'address or messages Telegram. The address gets only the event header; Telegram also ' +
      'gets the chat name and one line of essence, with no code and no paths.',

    guide: {
      contextTitle: 'Path: connect Jira, Confluence and GitLab',
      contextCaption:
        'Settings → the Integrations tab. Seven frames: an empty list, filling in, a live check, access for the agent, GitLab on an own installation, “forget key” and carrying over what is already connected.',
      contextCards: '1. An empty list and two ways in',
      contextCardsText:
        'Until asked, the panel stays a local application: nothing is set up and nothing goes outside. Only set-up integrations are listed; a new one is added with “Add integration”, and what already works for the agent — with “Find already connected”. A card added but not saved is gone after a reload.',
      contextFilled: '2. Filling in: one field is required, the rest depend',
      contextFilledText:
        'Without the site address the connector cannot be enabled, and the card says so. ' +
        'Email is for cloud only: there the key works paired with it, on Server/DC the ' +
        'field stays empty. “Deployment” still reads “not chosen” — the live check will ' +
        'decide. The token goes into the encrypted store and never returns to the screen.',
      contextChecked: '3. The connection check answers with a fact',
      contextCheckedText:
        'The panel asks Jira “who am I” — cheap and harmless. The card gains “connected”, ' +
        'the detected dialect (“cloud”) and the account name; the token is shown as a stub ' +
        'like atl…42a0. The dialect is remembered: cloud and Server/DC have different ' +
        'paths, and getting it wrong returns 404 on a perfectly good key.',
      contextMcp: '4. The same data for the agent, behind its own button',
      contextMcpText:
        'The “Connect Atlassian MCP” button adds the server to the MCP section like any ' +
        'other, with a health probe. The agent still holds no key: the proxy calls the ' +
        'panel, and the panel calls Atlassian. Removing it happens where any server is.',
      contextForge: '5. GitLab by token — without glab installed',
      contextForgeText:
        'The card is needed where the forge CLI cannot be installed. The installation URL is set for an own GitLab; the repository may be left out — it is then derived from the origin of the checked project. GitHub is the same kind of card next to it, with its own key. After the check the card keeps the bot name and the time.',
      contextForgotten: '6. “Forget the key” erases the key and switches the card off',
      contextForgottenText:
        'The button erases the key and the check result and disables the integration too: without a key it has no reason to be on. The URL and repository stay, the card stays in the list and shows “not checked” and “no key yet” again. To bring it back — paste a key and switch the toggle on again.',
      contextDiscover: '7. “Find already connected” — carrying over from MCP servers',
      contextDiscoverText:
        "The panel reads ~/.claude.json, the projects' .mcp.json and the MCP secrets file and recognises known systems by the server's package, image or URL. The key never reaches the screen — only its mask, and the transfer re-reads it from the same place. One finding per system is ticked; an incomplete one (here Telegram without a chat) is shown with what is missing but cannot be ticked, an already connected one is marked. After the transfer every integration is checked live right away.",

      notifyTitle: 'Path: get notifications without giving away too much',
      notifyCaption:
        'The same tab, a different question: not “what will the panel fetch” but “what ' +
        'goes out”. Three frames: receiver and signature, the check, picking events. Telegram ' +
        'is the next section.',
      notifyWebhook: '1. The receiver address and the signing secret',
      notifyWebhookText:
        'A webhook is one POST with JSON: Slack, Mattermost, an on-call bot, an internal ' +
        'bus. The secret field here is not an access token but a signing key, and the hint ' +
        'says so. Next to it is the list of what actually goes out: the event kind, the ' +
        'text and the project folder name — no prompt, no agent reply, no paths.',
      notifyChecked: '2. The check is a real send',
      notifyCheckedText:
        'You cannot ask an arbitrary address “who am I”, so the check sends a real event ' +
        'of kind test — that is how the receiver tells it from a live one. The panel ' +
        'retells the answer in words and adds whether the body was signed.',
      notifyEvents: '3. What to write about is picked with checkboxes',
      notifyEventsText:
        'Six events: run finished, run failed, case failed, agent asks for permission, ' +
        'agent asked a question and contour budget running out. This is the webhook list; ' +
        'Telegram gathers the same events into three groups (next section, step 4), but each card ticks ' +
        'its own — an on-call bot usually wants failures only. Core signals about a task’s ' +
        'progress do not come here: they show in the task feed.',
      tgTitle: 'Telegram: why and how to switch it on from zero',
      tgCaption:
        'Telegram keeps the agent from standing still while you are away from the computer. ' +
        'Six steps: why, connecting, what the messages look like, when to call, sessions outside ' +
        'the panel and the bot commands.',
      tgWhy: '1. Why, and the steps in order',
      tgWhyText:
        'The agent asks questions and requests permissions while you are away. With Telegram, ' +
        'a question or a permission from panel chats, the terminal and VS Code arrives with ' +
        'buttons and can be answered from the phone; the first answer counts — from the panel, ' +
        'the window on the computer or Telegram — and the other messages collapse. Answered in ' +
        'the window and in Telegram at once — to a permission or a question — and the CLI took the ' +
        'window: the Telegram message closes with “✅ Отвечено на компьютере”, not the phone’s ' +
        'answer. The end of a ' +
        'long turn or of a turn where the agent waits for you arrives too, and so do failures. ' +
        'The card before connecting says so under “Why this”, and the open “Step-by-step setup” ' +
        'walks the order: 1) @BotFather → /newbot → the token into the bot token field → Check; ' +
        '2) Connect → Start in the bot, confirm “is this you?”; 3) Send a test; 4) for terminal ' +
        'and VS Code sessions — Settings → Phone → “Agent on the computer”; 5) if your agent ' +
        'already listens to this bot — a second bot, its token in Advanced; 6) “When to call”: ' +
        'the minutes apply to panel chats, while questions from terminal and VS Code sessions ' +
        'arrive at once.',
      notifyTelegram: '2. The bot and you: connecting',
      notifyTelegramText:
        'Until Telegram is connected, the card shows only two steps. “1. Bot” — a token ' +
        'from @BotFather and Check: the panel saves the token and shows the bot’s name. ' +
        '“2. You” — Connect: open the link to the bot and press Start. The link carries a ' +
        'one-time code of this window: /start without it or with another code does not ' +
        'count and does not take the window. The panel shows the name and id of whoever ' +
        'sent /start and asks “is this you?” — only the confirmation writes you into the ' +
        'card, and the bot writes “Connected to AgentDeck”. /start from a group or after ' +
        'five minutes changes nothing. A bot the agent already listens to cannot be ' +
        'connected this way: the id goes into Advanced.',
      tgExamples: '3. What it looks like in Telegram',
      tgExamplesText:
        'Three frames, real messages: built by the same code that sends to Telegram, with the ' +
        'bubble drawn from them. A question from a VS Code session with its options as buttons; ' +
        'a permission with “✅ Разрешить”, “⛔ Запретить” and “✍️ Свой ответ”; a turn end “⏳ Агент ' +
        'ждёт вас”. Telegram messages are written in Russian, so the frames stay Russian in the ' +
        'English help too. The same frames open on the card under “What it looks like in ' +
        'Telegram”. A message reads at a glance. The ' +
        'first line, in bold, is the kind, the project after a folder mark and the session ' +
        '(up to 40 characters): “✅ Задача закрыта · 📁 shop · Аудит проекта”, “⏳ Агент ' +
        'ждёт вас · …”, “❓ ВОПРОС 1/3 · …” and “🔐 РАЗРЕШЕНИЕ · …” (with buttons), “⏳ ' +
        'ОТЛОЖЕНО D-3 · …”, “🛑 ОШИБКА · …”, “🧪 ТЕСТЫ · …”; another CLI, ' +
        'VS Code and the terminal go between the project and the session: “📁 shop · Codex · ' +
        'Аудит проекта”, “📁 shop · VS Code · …”; with no known project there is no mark. ' +
        'The second line is the essence, exactly once: for “Задача закрыта” one or two ' +
        'sentences on what was done; for “Агент ждёт вас” “Нужно решить:” and the question ' +
        'with its options as a numbered list when they are named, or “Нужно разрешение:” and ' +
        'the tool; for a question with buttons its text (up to 300 characters, up to 1500 ' +
        'for a core question so every named requirement fits; then “…полностью в панели”; ' +
        'a core question sent as text without buttons is cut at the same limit with a plain “…” — ' +
        'the next line of the message already points to the panel; the limit counts UTF-16 units ' +
        'and a cut spares only a surrogate pair, so an ordinary emoji at the boundary stays whole ' +
        'while a composite one — a flag, a family — can be split), ' +
        'the description or the command itself (up to 80 ' +
        'characters), what to decide on a D-n, “Агент упал”, “5 из 120 упали”. ' +
        'A turn end carries “шёл 12 мин” under the essence (a turn under half a minute goes ' +
        'without that line). Options ' +
        'of a question with buttons come as a numbered list only ' +
        'when at least one has a description; otherwise the buttons are enough. The command, ' +
        '“why you decide”, the group and the rule code are folded into a quote, and the last ' +
        'line is an “Открыть чат →” link to this chat in the panel (the 127.0.0.1 address of ' +
        'this computer). No hashtags. A question from a VS Code or terminal session that ' +
        'the panel hook does not hold comes in the same shape but without buttons, with the ' +
        'line “Ответь в VS Code — отсюда ответ туда не дойдёт” (“в терминале”, “на ' +
        'компьютере”): an answer from Telegram would start a copy of that session in the ' +
        'panel while the question there kept waiting. Once the hook takes the question, ' +
        'buttons appear in the same message; there is no second one. ' +
        'A call with several questions is one message: buttons belong to the current question, ' +
        'the others are lines under it — upcoming ones “⏭ 2/2 …”, answered ones “✅ 1/2 … — ' +
        'answer”. The answer goes to the agent once all are answered; an answer in the window ' +
        'on the computer meanwhile closes the message with “✅ Отвечено на компьютере”. ' +
        'Secrets are masked and paths fold to the file name; notifications without buttons ' +
        'carry no code, prompt or whole agent answer — only those one or two sentences.',
      notifyAnswers: '5. Connected Telegram: when to call',
      notifyAnswersText:
        'The connected card is short. The switch: off means nothing goes out and answers ' +
        'are not listened to. Next to it one word about the link — “working · @bot” or ' +
        '“error” with the reason in plain words (Telegram rejected the token, not ' +
        'delivered, the bot has a webhook). “You: name (@nick)” — who is connected; ' +
        'Reconnect repeats /start. “When to call” — three groups. “The agent waits for you” ' +
        '— a question or a permission you did not answer in the panel within the set ' +
        'minutes: it arrives with Allow / Deny or the options, and a press decides it the ' +
        'same way as the panel button. The minutes are for panel chats: a question from a ' +
        'terminal or VS Code session goes at once, as its own message (step 5). A group ' +
        'question and a deferred D-n go at once too. ' +
        'After the panel starts and after the computer wakes from sleep no digest goes out ' +
        'for two minutes: what piled up waits in case you are already answering in the ' +
        'panel; a terminal or VS Code session question is not held by this pause (step 5). ' +
        '“Task closed or the agent waits for a decision” — a turn end after work ' +
        'longer than the set minutes, and only two kinds: “✅ Задача закрыта” when the ' +
        'agent itself writes that the whole task is closed (not a “zone”, not a “phase”, ' +
        'not “almost”), and “⏳ Агент ждёт вас” when the turn ended with a question, a ' +
        'request to decide or a pending question. An intermediate stop never arrives: ' +
        '“waiting for agents”, “the gate is still running”, “next I do …”, a turn followed ' +
        'by more work within 20 seconds, a group member, a wake-up the agent scheduled for ' +
        'itself; in doubt, nothing is sent. A question that already went out as its own ' +
        'message is not sent twice. For panel chats the time is the turn; for terminal and ' +
        'VS Code sessions it counts from your last message, and their “Агент ждёт вас” ' +
        'arrives at any turn length: the agent stands still and you are not at the window ' +
        '(0 minutes switches this off too). The panel learns such a turn ' +
        'ended only from its Stop hook in the Claude Code settings (“Agent on the computer” ' +
        'in the phone app writes it): no hook, or the panel closed at that moment — no ' +
        'message; a turn the Stop hook pushed back or a message from the phone continued has ' +
        'not ended. “Something broke” — a failed run and red tests. One Save writes ' +
        'everything; if half of it did not save, the card ' +
        'says which half. Buttons and answers are taken only from your id in the private ' +
        'chat with the bot; a button is signed and works once, and a press on a question ' +
        'that is gone answers “уже не актуально” and sends nothing to the chat. When ' +
        'everything in a message is answered, it collapses at once into an outcome line ' +
        'without buttons: “✅ Разрешено 15:54 · git push · 📁 shop · Аудит проекта”, ' +
        '“✅ Ответ: Хорошо 15:54 · …”, “⛔ Запрещено 15:54 · …”, “💻 Отвечено в панели · …”, ' +
        '“✅ Отвечено на компьютере · …”, “⛔ Ответ: text 15:54 · …”, ' +
        '“⌛ Уже не актуально · …”; nothing is deleted by itself. A reply to any bot message ' +
        'about a chat — a question, a permission, Done, Error, Tests — goes into that chat ' +
        'as text, and the bot answers “✉️ Отправлено в «чат»”. A reply to an open question ' +
        'answers it, to a closed one it is a normal message to the chat; a reply to a ' +
        'question without buttons sends nothing — the bot reminds you where to answer. A ' +
        'task-core question, while «Answer the core from Telegram» is off, arrives as the text ' +
        '“Ядро ждёт ответа” without buttons, and a reply to it is not passed to the core: the bot ' +
        'refuses with a link to the task — the panel or the phone takes the answer, signed with ' +
        'the device key. A press on a button of an older message about such a question collapses ' +
        'it into “🔒 Ответ ядру — в панели или с телефона · …” and decides nothing. With the ' +
        'switch on, core questions arrive with buttons — see «Telegram and the task core». A ' +
        'VS Code or terminal session gets the message through the hook, never as a new ' +
        'panel run. Photos and image ' +
        'files (and PDF) up to 20 MB together go with the text as attachments; an album ' +
        'goes as one send, its caption is the answer text: “📎 Отправлено: 2 картинки + ' +
        'текст”. A VS Code session takes no pictures — text only, and the bot says so. When ' +
        'it is unclear which chat a reply is for — one line of explanation, not silence. ' +
        'The collapsed Advanced holds your id by hand, replacing the token, a separate ' +
        'answers bot (only if the agent already listens to this one), the contour budget ' +
        'with a plain hint, “Reconnect the bot”, the last send and the answers state. An ' +
        'overloaded Telegram (429): the panel waits as long as it asks (up to two minutes) ' +
        'and retries, and messages to one chat do not overtake each other; a dropped ' +
        'network gets one retry. A changed token or switching off restarts or stops the ' +
        'polling by itself.',
      tgOutside: '5. Terminal and VS Code sessions',
      tgOutsideText:
        'A session outside the panel writes to Telegram with buttons only through the panel ' +
        'hook — “Agent on the computer” writes it (Settings → Phone). A line on the connected ' +
        'card says whether it is there: “Sessions in the terminal and VS Code write here too” or ' +
        '“…do not write here” with a Turn on button that leads to Phone. With the hook, a question or ' +
        'a permission of such a session goes at once, each as its own message, without waiting ' +
        'for the “When to call” minutes or the two quiet minutes after the panel starts or the ' +
        'computer wakes: the dialog on the computer is already open, and the agent’s own Telegram ' +
        'bridge, if there is one, has already yielded the question to the panel. If the panel ' +
        'restarts mid-question, the hook registers it again by itself and the buttons of the ' +
        'earlier message keep working; while the panel is down you can answer in the window. ' +
        'A subagent’s question is found in the subagent’s own transcript and ' +
        'marked “· субагент” after the session name. A permission gets a third button, “✍️ ' +
        'Свой ответ”: the bot asks for a text reply, the call is denied, and the agent gets your ' +
        'text as the answer and carries on with it. Answered in the window on the computer — ' +
        'the hook releases the request, the panel checks answers at once, and within 6 seconds ' +
        'the message collapses into “✅ Отвечено на компьютере · 15:54”. Task ' +
        'core sessions are left alone by this hook: their questions and turn ends go through ' +
        'the core (section «Telegram and the task core»). Without the hook only notifications ' +
        'arrive: a question without buttons, with a line saying where to answer it.',
      notifyCommands: '6. Bot commands',
      notifyCommandsText:
        'The owner’s commands work in the private chat with the bot: /status — how many ' +
        'conversations are running (“📁 project · session” with secrets masked, and minutes), how ' +
        'many wait for you and the subscription load (“session 13% · week 62%” when known); ' +
        '/waiting — send everything that waits for an answer now, without waiting for the ' +
        'set minutes (the new message first, then the old one loses its buttons); /task text — ' +
        'put a task into the core board «Inbox» (details in «Telegram and the task core»); with ' +
        'the core alive /status adds the line “🧠 Задачи ядра: N” and up to six tasks with their ' +
        'stage; /clear — ' +
        'remove everything the bot wrote and your commands younger than 48 hours, except ' +
        'what waits for an answer (the “🧹 Убрал N” reply vanishes after 30 seconds; older ' +
        'than 48 hours — chat menu → Clear history); /help — the command list. The bot gets ' +
        'its command menu by itself when polling starts; messages not from you go ' +
        'unnoticed. The “Открыть чат →” link points to 127.0.0.1 — it opens on this ' +
        'computer; the server knows no panel address for the phone.',

      bridgeTitle: 'If the agent has its own bridge to Telegram',
      bridgeCaption:
        'The agent’s own Telegram channel, an MCP server or a hook of its own is a second ' +
        'sender of the same questions. So that a question neither arrives twice nor gets lost, ' +
        'the bridge has something to ask the panel.',
      bridgeNoPoll: 'The panel does not listen to someone else’s bot',
      bridgeNoPollText:
        'The panel does not poll a bot the agent already listens to for answers: two pollers ' +
        'of one bot steal each other’s presses. The card says so; answers from the panel need a ' +
        'second bot — its token goes into Advanced.',
      bridgeContract: 'What the panel delivers itself',
      bridgeContractText:
        'A bridge yields questions and permissions of sessions outside the panel to the panel ' +
        'only when the Telegram answers settings file says “enabled” and GET ' +
        '/api/outside/relay answers enabled: true. enabled is the promise “I deliver it ' +
        'myself”: relaying is on, the panel hooks are in place, and when answers are on, ' +
        'their bot really listens and writes to the owner without refusals. The same bot as ' +
        'the agent’s, a webhook, no owner, a polling failure (network, computer asleep) or ' +
        'Telegram refusing a send — enabled: false with the switch on, and the bridge sends ' +
        'itself. The panel judges each question the way the bridge ' +
        'judged it: by what it answered from one second before the hook’s start to three ' +
        'seconds after the question was registered, since the CLI starts both hooks at once. The bridge ' +
        'could have yielded — the panel sends; it could not — the panel waits until the bridge ' +
        'starts watching the call (which it does once it has sent the question) and then stays ' +
        'silent even after polling is back, so there is usually one message. No watching ' +
        'within 12 seconds of registration means the bridge skipped the question (for ' +
        'example, CLAUDE_TG_RELAY=0 in that session’s own environment), and the panel sends ' +
        'it. On a slow link a bridge that sends AskUserQuestion questions one by one may miss ' +
        'that deadline — then a repeat is possible, never a loss. A bridge that started ' +
        'watching and died before the answer (terminal closed, a crash) stops watching, and ' +
        'when watching does not resume within 10 seconds the panel sends the question. ' +
        'A question the hook registered again after ' +
        'a panel restart is sent by the panel. When polling stops on 409 (someone else listens ' +
        'to the bot) and a yielded question has not gone out yet, it goes at once: sending needs ' +
        'no polling. A failed send is retried after 5 seconds, then less often, up to a minute, ' +
        'honouring Telegram’s request to wait; with nothing left to send, the panel checks on ' +
        'the same schedule that it can write to the owner (a few seconds of “typing…” in the ' +
        'chat) and, once it can, takes the questions back. Before every send the question is ' +
        'checked against the session record: if it was already answered in the window, it does ' +
        'not go out, even when the hook died before letting the request go. ' +
        'The switch itself is the switchedOn field, ' +
        'which the panel and the phone show. ' +
        'The answer carries no token and no chat id. The panel answers from memory without ' +
        'parsing files: the bridge waits 800 ms for it, and a late answer would mean two ' +
        'messages about the same question.',
      bridgeBoth: 'Who writes about what',

      bridgeBothText:
        'The panel skips the “Агент ждёт вас” turn end of a session outside the panel only ' +
        'when the bridge has already written about that same turn: the Claude Code settings ' +
        'hold a hook with the word telegram in its command (the panel’s own hooks aside), and ' +
        'its “waiting for an answer” note about this turn went out — the panel sees that from ' +
        'the bridge’s own record. The bridge writes that record before sending, so the panel ' +
        'trusts it only when the bridge has something to write with: the inbox core lies next ' +
        'to the hooks layer, and the bot and chat (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID) are in ' +
        'its secrets file or environment. Otherwise the panel sends “Агент ждёт вас” itself. ' +
        'The bridge’s rule is narrower than the panel’s: it does not ' +
        'count “Жду отмашки…” or “Шаг за вами” as waiting, and then the panel sends “Агент ждёт ' +
        'вас” itself, so such a turn is never left without a message. “Задача закрыта” and ' +
        'everything about panel chats still comes from the panel: the bridge knows nothing ' +
        'about them.',

      coreTitle: 'Telegram and the task core',
      coreCaption:
        'The answers bot also talks to the task core: core questions come with buttons, a ' +
        'finished task, an opened MR, a failure and a window wait come as notices, a new task ' +
        'goes in with /task. One switch on the Telegram card turns it on.',
      coreBinding: 'Answer the core from Telegram',
      coreBindingText:
        'The switch shows once the answers bot is connected. On, it records this chat’s ' +
        'fingerprint with the core: “The core knows this chat: task questions come with ' +
        'buttons”. Off — questions arrive as text with a link to the panel. With the core not ' +
        'running the card says the binding cannot be checked. From Telegram you can answer a ' +
        'question, allow one asked call, cancel or rework a task, switch the model or CLI, send ' +
        'an entry to «Inbox». Granting a permission wider than the question, changing a route or ' +
        'the settings, taking a task over, publishing, allowing a ticket write — only in the ' +
        'panel or from the phone: your Telegram account is reachable from this same machine, the ' +
        'phone key is not. If the core no longer knows the chat (the binding was removed), a ' +
        'press answers “Ядро не узнало этот чат — включите «Отвечать ядру из Telegram» заново”. ' +
        'A write that widened the core settings (the chat binding turned on, a repository added) ' +
        'is named by a line “Запись расширила настройку (Telegram): …” under the switch and the ' +
        'repositories field.',
      coreAsks: 'A core question with buttons',
      coreAsksText:
        'The question arrives at once, without the «When to call» delay, one message per ' +
        'question. The buttons are only the options the core accepts from Telegram; when any is ' +
        'hidden, the line “🔒 Остальные варианты — в панели или с телефона” says so. A model ' +
        'question takes your own text — reply to the message; the “✍️ Свой ответ” button shows only ' +
        'where the core accepts free text. If the question changed meanwhile — ' +
        '“Вопрос изменился — ничего не отправлено, свежая копия ниже”. Answered in the panel — the ' +
        'message collapses into “Отвечено в панели”, withdrawn — into “Уже не актуально”.',
      coreNotices: 'Task notices',
      coreNoticesText:
        'Four kinds: done, MR opened, failed and waiting for a window. What leaves is the task ' +
        'name and one line of essence with secrets masked — no code, paths or prompt; the link to ' +
        'the task in the panel is text. A live task carries “🔁 На доработку” (the bot asks you to ' +
        'reply to a prompt with what to rework) and “⏹ Стоп”; a finished one has no stop. “🔀 ' +
        'Открыть MR” — only for an https address not on this computer. The window card offers to ' +
        'move the task to another CLI or model with a button. A core refusal shows as a line ' +
        'under the message.',
      coreTask: 'A task from Telegram — /task',
      coreTaskText:
        '“/task fix login” puts an entry into the board «Inbox» with the Telegram source. The ' +
        '«Repositories for Telegram tasks» field on the card holds one repository per line, at ' +
        'most eight, a path and optionally “ @ branch”. With repositories set the entry carries ' +
        'them and the message has “▶️ В работу”: a start from Telegram by the same road as from ' +
        'the board. Empty — no button, the entry waits for a repository on the board. A start ' +
        'refusal comes as a Russian line (no repository, no longer in «Inbox») with a link to the ' +
        'board.',
      coreQuiet: 'Quiet hours',
      coreQuietText:
        'The «Quiet hours» row holds a start and an end. In between, notices pile up and arrive ' +
        'as one digest at the end: “🌙 Пока было тихо (N):”, a line per event. Questions the ' +
        'agent is blocked on are held only with «hold questions … too» ticked; a core question ' +
        'with its own default action is always held by quiet hours. Quiet hours cover the ' +
        'panel’s run notices too, and what is held survives a panel restart: if the window ended ' +
        'while the panel was down, the digest arrives soon after it starts.',

      inboxTitle: 'Tracker and forge as a core inbox source',
      inboxCaption:
        'The Jira and GitLab cards let the task core read tickets for the board «Inbox» (help ' +
        '«Task core» → «Inbox from the tracker»). The core takes the address from the card and ' +
        'the key from the same store; it writes nowhere except one line into a ticket with your ' +
        'approval.',
      inboxReads: 'What is read',
      inboxReadsText:
        'Jira — tickets by labels, assigned to you or by your own JQL. GitLab — issues by labels ' +
        'or assigned to you, MRs where you are a reviewer, and your MRs with open threads. GitHub ' +
        'is never an inbox source. The tracker itself judges the query; it never goes through a ' +
        'model. Assignees, author and components of a ticket are read too — for the board filter ' +
        'and card. For entries that arrived earlier the core fills them in the background by key, ' +
        'in batches and at most once every six hours per entry; that never marks the ticket ' +
        '«changed».',
      inboxFails: 'When the tracker does not answer',
      inboxFailsText:
        'A list longer than 500 entries counts as not read: the search shows «The source did not ' +
        'answer», and the poll leaves board entries as they were — none is removed. A 429 with a ' +
        'Retry-After makes that source wait that long; the other sources keep being polled. No ' +
        'access — «check the tracker account in Integrations».',
    },

    notTitle: 'What this tab is not',
    notCaption: 'Five expectations it does not meet, every one of them on purpose.',
    notColumn: 'Not here',
    notMeaningColumn: 'How it actually works',
    notSync: 'Not a sync',
    notSyncText:
      'The panel pulls nothing in the background and keeps no copy of your issues. A ' +
      'request goes out when the screen that shows it is open, or a button is pressed. Only ' +
      'the task core polls the tracker in the background — and only the inbox sources you set ' +
      'up on the board.',
    notAuto: 'Not auto-publishing',
    notAutoText:
      'From the panel a defect, a report or a comment leaves only on a click. An agent ' +
      'with Atlassian MCP connected writes on its own — see “The agent writes outward on ' +
      'its own through MCP”. A disabled integration greys the button out together with ' +
      'the reason, rather than failing silently.',
    notAgentKey: 'Not a key for the agent',
    notAgentKeyText:
      'The token lives in the panel. The agent gets access through its own button and ' +
      'travels via the panel’s proxy — no key in its prompt or its configuration.',
    notDelete: 'Not a deletion tool',
    notDeleteText:
      'The panel deletes nothing in Jira or Confluence and merges nothing in a forge. ' +
      'Everything it can do outward is create, comment and overwrite a Confluence page body.',
    notBlocker: 'Not a reason to stop',
    notBlockerText:
      'A dead integration breaks neither a test run, nor a conversation, nor the panel’s ' +
      'start: the refusal shows as card state and work goes on.',

    storageSettings: 'Card settings',
    storageSettingsValue: 'agentdeck/state.json → integrations (addresses, deployment, events)',
    storageTokens: 'Tokens',
    storageTokensValue: 'agentdeck/provider-keys.enc, keys int:<id> (AES-256-GCM)',
    storageCoreRead: 'Who else reads the tokens',
    storageCoreReadValue:
      'the task core — the GitLab or GitHub key under the same name, for its tasks’ MRs (create, ' +
      'edit the description, answer review threads); it only reads the store, and its journal ' +
      'gets the kind of access, never the key itself. It also takes the address of every ' +
      'enabled GitLab or GitHub card: your MCP server that talks to that site (or to the cloud) ' +
      'only reads in a core task — only the core publishes. The address is read on every step, ' +
      'so a card edit takes effect without a restart. For the board «Inbox» the core reads the ' +
      'Jira and GitLab address and key the same way; into a ticket it writes one line with the ' +
      'MR link, and only on your approval from the panel or the phone',
    storageHealth: 'Check verdicts',
    storageHealthValue: 'agentdeck/state.json → integrationHealth (state, reason, account)',
    storageLinks: 'Project links',
    storageLinksValue: 'agentdeck/state.json → keyed by the normalised project path',
    storageMcp: 'The “Connect MCP” button',
    storageMcpValue:
      'the active CLI’s MCP configuration; for Claude Code that is .claude.json — beside ~/.claude, or inside a directory set explicitly',

    canCheck: 'Check the connection and show which account the panel signed in as',
    canDetect: 'Detect cloud or Server/DC by a live probe and remember the answer',
    canMcp: 'Hand the same access to the agent through a proxy, without giving it the key',
    canNotify: 'Push events to your own address and to Telegram, as picked',
    canSign: 'Sign the webhook body with HMAC-SHA256 when a secret is set',
    canForget: 'Forget the key: token erased, card switched off, address and other fields kept',
    cantSso: 'Sign in via SSO or a password: integrations work by token only',
    cantDelete: 'Delete or close anything in an external system',
    cantBackground:
      'Poll external systems in the background with no screen open — only the task core does that, for the inbox sources set up',
    cantSendBody: 'Send out a prompt, an agent reply or file paths',
    cantAddBot: 'Add the bot to your Telegram chat for you',

    refusalsTitle: 'Refusals and what they mean',
    refusalsCaption: 'Exactly what the panel shows, and what to do about it.',
    refusalsColumn: 'What is shown',
    refusalsMeaningColumn: 'Reason and way out',
    refusalNotConnected: '“… is not connected: enable it and save a token”',
    refusalNotConnectedText:
      'A 404, not a 502: this is not a connectivity failure but a card that is off or ' +
      'unfilled. The agent gets the same sentence through the MCP proxy.',
    refusalNoToken: '“The token is not saved”',
    refusalNoTokenText:
      'The check refuses BEFORE any outbound request — the panel does not go online ' +
      'without a key. The webhook is the exception: its signing secret is optional.',
    refusalNoBaseUrl: '“The integration cannot be enabled without this field”',
    refusalNoBaseUrlText:
      'The site URL is required on the Jira and Confluence cards, the installation URL on Test IT. Without it there is nothing to build a single request from.',
    refusalWrongDialect: 'A 404 with a perfectly good token',
    refusalWrongDialectText:
      'Usually the deployment kind is wrong: cloud and Server/DC have different paths to ' +
      'Confluence. Press “Check connection” — the dialect is probed and remembered.',
    refusalForge401: 'A 401 from the forge',
    refusalForge401Text:
      'The token belongs to another installation or lacks the right scope. GitHub wants ' +
      'access to issues, GitLab the api scope.',
    refusalTelegramChat: 'Telegram refuses the test message',
    refusalTelegramChatText:
      'Most often the bot was never added to the chat, or the id has a typo. The panel ' +
      'shows Telegram’s answer as it came instead of hiding it behind a generic failure.',
    refusalDiscoverTwice: '“Two servers are selected for … — keep one”',
    refusalDiscoverTwiceText:
      'One system on one site was found in two MCP servers (say, a shared and a project one). The transfer refuses as a whole without writing anything: tick one. Servers of one system on different sites are not a repeat: each lands as its own connection. A site that is already connected is replaced (marked “replaces the saved one”); another site, while the primary is in use, becomes a new connection labelled by its address, and the primary is left alone.',
    refusalDiscoverIncomplete: '“…is missing: …”',
    refusalDiscoverIncompleteText:
      'The server found has no URL, key or chat. Such a finding cannot be carried over — add the integration by hand or complete the server.',
  },

  shots: {
    atlassian: {
      '01-cards':
        'The Integrations tab with no integration yet: “Add integration”, the “Find already connected” button and the empty state',
      '02-filled':
        'A filled Jira card: the URL is required, the email is for cloud only, “deployment” not chosen yet',
      '03-checked':
        'After the check: “connected”, the detected “cloud”, the account name and the key stub atl…42a0',
      '04-mcp':
        'The MCP section after the button: agentdeck-atlassian added like any other server, with a probe',
      '05-forge':
        'GitLab by token: an own installation, “Signed in as qa-release-bot” and the check time',
      '06-forgotten':
        'After “Forget the key”: address and repository kept, no key, toggle off, state back to “not checked”',
      '07-discover':
        '“Find already connected”: GitLab from an MCP server with its URL and key mask is ticked, Telegram without a chat is shown but cannot be ticked',
    },
    notify: {
      '01-webhook':
        'The webhook card: the receiver address, five events and a signing secret — not an access token',
      '02-webhook-checked':
        'Checking the webhook is a real send: “The receiver answered the test event (body signed)”',
      '03-events':
        'Picking events: a permission request added to the failures — each card ticks its own list',
      '04-telegram':
        'Telegram not connected: the Bot step with the token and the You step — /start arrived, the panel asks “is this you?”',
      '05-telegram-answers':
        'Telegram connected: whether it works, “You: name”, three “When to call” groups and one Save',
      '06-telegram-howto':
        'Telegram not connected: “Why this” in view, “Step-by-step setup” open — six steps',
      '07-telegram-examples':
        'Telegram connected, “What it looks like in Telegram” open; terminal and VS Code sessions do not write here — Turn on',
    },
    'telegram-examples': {
      '01-question':
        'A VS Code session’s question: options with descriptions as a list, buttons and “✍️ Свой ответ” (the bot writes in Russian)',
      '02-permission':
        'A VS Code session’s permission: “✅ Разрешить”, “⛔ Запретить” and “✍️ Свой ответ” (the bot writes in Russian)',
      '03-turn-end':
        'A turn end “⏳ Агент ждёт вас”: what to decide in one line, the chat link below (the bot writes in Russian)',
    },
    'telegram-core': {
      '01-binding':
        'The Telegram card: «Answer the core from Telegram» on, the core knows this chat',
      '02-repos':
        'The «Repositories for Telegram tasks» field: path and branch, a /task entry starts with “В работу”',
      '03-quiet':
        'The «Quiet hours» row: 22:00 to 08:00, questions the agent is blocked on are not held',
    },
  },

  diagrams: {
    'who-calls-whom':
      'The tab’s three directions: the panel fetches context, hands results over on a button, and pushes events outward',
    'telegram-writers':
      'Who writes to Telegram: session hook → panel → answers bot; the agent’s own bridge reads enabled and steps aside; core tasks go through the core',
    'telegram-core':
      'Telegram and the task core: chat binding, questions with buttons, notices with rework and stop, /task into «Inbox», quiet hours and the digest',
  },
};
