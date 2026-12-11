---
name: friday-gmail
description: Read, search, triage, and draft (never send) email in Gmail via the friday-gmail CLI. Use when asked to check mail, find a message or attachment, clean up an inbox, or prepare an email or reply draft in an account configured for friday-gmail.
---

# friday-gmail: Gmail from the command line, drafts only

`friday-gmail` (npm: `friday-gmail-cli`) is a zero-dependency Gmail CLI with a
hard safety property: it has NO send command. `draft` creates unsent Gmail
drafts; a human reviews and clicks send in Gmail. Never look for a send path,
never suggest adding one, and never present a created draft as "sent".

## Setup expectations

- The binary is `friday-gmail` (global install) or `npx friday-gmail-cli`.
- Config file (accounts, label prefix, state dir) resolves in this order:
  `--config <file>`, `$FRIDAY_GMAIL_CONFIG`, `./friday-gmail.json`,
  `~/.config/friday-gmail/config.json`. If a command fails with "no config
  found" or an unexpected account list, the wrong config was picked up; pass
  `--config` explicitly.
- Secrets come from env vars (`GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`,
  plus one refresh-token var per account). If they are missing, ask the user how
  they inject secrets (Doppler, direnv, 1Password CLI) rather than hunting for
  token files; tokens are never stored on disk.
- First-time auth is `auth-url` then `auth-exchange` (see the README); only walk
  the user through it if a token is genuinely missing.

## Commands

- `--version`: the installed version (needs no config).
- `accounts` — account keys + token status. Run this first when unsure.
- `count` — inbox/thread/unread counts per account.
- `inbox [account] [--max N]` — JSON lines: id, threadId, from, subject, date,
  labels, snippet, deep link.
- `search [account] <gmail-query> [--max N]` — full Gmail query syntax
  (`from:x newer_than:7d has:attachment` etc.).
- `search ... --ids` prints only `{id, threadId}` per message (500 per
  request, no per-message fetch); `meta [account] <msgId...>` prints the full
  search line for given ids, in order, skipping (with a stderr note) any that no
  longer exist. Use the pair for large listings where you already know most
  messages: it avoids rate limits.
- `get [account] <msgId> [--html]`: from/to/cc/reply_to + text body +
  attachment metadata; `--html` adds the raw HTML part (e.g. to see how a
  human reformatted a draft). `inbox` and `search` lines carry `cc` and
  `reply_to` too.
- `thread [account] <threadId> [--html] [--all]`: the whole conversation, one
  `get`-shaped JSON line per message, oldest first; Trash and Spam messages are
  left out unless `--all`. Read-only, marks nothing as read. Use it to read
  the full back-and-forth before drafting a reply.
- Attachments (in `get` and `thread`) carry `contentId` and `inline`: an
  `inline: true` part is an image shown in the body (signature logo, pasted
  screenshot), not a file the sender attached.
- `attachment [account] <msgId> <attachmentId> <outPath>` — download.
- `draft [account] <emailFile> [--sig <htmlFile>] [--reply <msgId>] [attach...]`
- `drafts [account] [--max N]` / `draft-discard [account] <draftId>` — list or
  delete UNSENT drafts.
- `archive` / `trash` / `restore` / `label` — triage verbs; archive and trash
  tag messages under the configured label prefix and `restore` undoes both.
  Pass all the ids in one call: all three batch up to 1000 per request
  (`trash` adds Gmail's TRASH label; it falls back to one Trash request per
  message only if Gmail refuses that).
- `label [account] <name> <msgId...>` adds a label (created if missing; an
  existing one is matched regardless of case). `unlabel` with the same
  arguments removes it and never creates it: a missing label prints
  `unlabeled 0: no label ...` and exits 0. For both, pass all the ids in one
  call: they batch up to 1000 per request and work on messages in Trash.
- Rate limits (429 / 403 `rateLimitExceeded`) are retried with backoff for
  about two minutes, with a `rate limited ... retry n/7` note on stderr; only
  then does the command fail. Other API errors fail immediately.
- The `[account]` key is optional when the config defines exactly one account.

## Drafting correctly

1. The email file is: `To:` (+ optional `Cc:`) and `Subject:` header lines
   (German `An:`/`Kopie:`/`Betreff:` also accepted), one blank line, then a
   PLAIN TEXT body. The tool builds multipart text+HTML itself: blank-line
   paragraphs, `1.` / `2)` lines as a real numbered list and `-` / `*` lines as
   a bullet list (indent a line to continue the previous item; a blank line
   between items is fine). A single `1.` or `-` line stays plain text. Never
   put HTML in the body; write lists as plain `1.` / `-` lines instead. The
   one inline markup is `**bold**` within a single line (e.g. a section
   heading or a list item's lead-in): bold in the HTML part, asterisks
   stripped from the plain-text part.
2. For a reply, ALWAYS pass `--reply <msgId>` (find the id via `search`/`inbox`).
   It sets the thread id and In-Reply-To/References headers so the draft lands
   inside the existing conversation; without it Gmail starts a new thread. Keep
   the `Re: <original subject>` subject and set `To:` yourself. Check the
   original's `cc` (from `get`/`search`) and carry it over as `Cc:` unless the
   user wants a narrower reply. If the draft output has `not_included`, those
   addresses were on the original but are missing from your draft: add them and
   redraft, or tell the user you left them out on purpose. Forwards (subject
   `Fwd:`/`Fw:`/`WG:`) are not checked, and your own addresses never show up.
3. `--sig <htmlFile>` appends an HTML signature after the body, and its text
   (after a `-- ` line) to the plain-text part; a `.txt` with the same name next
   to the HTML file replaces that text when it exists.
4. Report back the draftId and the `#drafts` deep link from the JSON output, and
   state clearly that the draft is unsent and awaiting review. To remove a bad
   draft, use `draft-discard <draftId>`.

## Triage etiquette

- Reading is always safe. `archive`/`trash`/`label`/`unlabel` modify the user's mailbox:
  do them when the user asked for triage, and summarize what was moved with
  message ids so any action can be undone with `restore <msgId...>`.
- Trash is Gmail's trash (recoverable ~30 days); the tool's `gmail.modify`
  scope cannot permanently delete anything.
