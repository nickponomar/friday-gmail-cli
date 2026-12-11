#!/usr/bin/env node
// friday-gmail: a Gmail CLI for AI agents that structurally cannot send email.
// It reads, labels, and drafts. A human clicks send.
//
// Safety properties (the whole point):
//   * No send capability exists in this code. Not a flag, not a hidden command.
//     `draft` creates an UNSENT Gmail draft; nothing leaves until a human clicks
//     send in Gmail.
//   * OAuth scope is gmail.modify only, so it cannot permanently delete mail.
//   * archive/trash tag messages under a configurable label prefix as an audit
//     trail, and `restore` undoes them.
//
// Zero dependencies, Node 18+. Configuration comes from a JSON config file
// (see friday-gmail.example.json), resolved in this order:
//   --config <file>  >  $FRIDAY_GMAIL_CONFIG  >  ./friday-gmail.json
//   >  ~/.config/friday-gmail/config.json
//
// One-time auth (two-step, the browser can be on any device):
//   auth-url [account]            print consent URL (PKCE verifier saved to state)
//   auth-exchange <redirect-url>  exchange the pasted redirect URL/code for a
//                                 refresh token; prints which mailbox it belongs to
// Commands ([account] is optional when the config defines exactly one account):
//   --version                     print the installed version (no config needed)
//   accounts                      list account keys and which have tokens
//   count                         inbox message/thread/unread counts per account
//   inbox [account] [--max N]     inbox messages as JSON lines (metadata incl. cc/reply_to + snippet)
//   search [account] <q> [--max N] [--ids]  all-mail search (Gmail query syntax) as
//                                 JSON lines; --ids prints only {id, threadId} from the
//                                 list pages (500 per request, no per-message fetch)
//   meta [account] <msgId...>     the search line for each id, in order; a missing
//                                 id is skipped with a note on stderr
//   get [account] <msgId> [--html]  full message: from/to/cc/reply_to, text body,
//                                 attachments; --html adds the raw HTML part
//   thread [account] <threadId> [--html] [--all]  every message of a conversation,
//                                 oldest first, one `get`-shaped JSON line each;
//                                 Trash/Spam left out unless --all. Read-only.
//   attachment [account] <msgId> <attachmentId> <outPath>
//   draft [account] <emailFile> [--sig <htmlFile>] [--reply <msgId>] [attachmentPath...]
//                                 create an UNSENT draft; --reply <msgId> threads it
//                                 into that message's conversation and reports anyone on
//                                 the original (From/Reply-To, To, Cc) missing from the
//                                 draft as "not_included" plus a stderr warning (not for
//                                 Fwd:/Fw:/WG: subjects; own addresses excluded). The emailFile has
//                                 To:/An: + Subject:/Betreff: (optional Cc:/Kopie:)
//                                 header lines, a blank line, then the body. Drafts are ALWAYS built as
//                                 multipart/alternative (text + HTML; paragraphs and
//                                 "1." / "-" lines become real HTML lists) so the layout
//                                 survives editing in HTML mail clients. **bold** on one
//                                 line renders bold in the HTML part (asterisks stripped
//                                 in the text part). --sig appends an optional HTML signature.
//   drafts [account] [--max N]    list unsent drafts (draft id, thread, to, subject)
//   draft-discard [account] <draftId>  delete an UNSENT draft (sent mail is never
//                                 deletable here; this only affects drafts)
//   archive [account] <msgId...>  remove INBOX, add <prefix>/archived. Batched.
//   trash [account] <msgId...>    move to Trash, add <prefix>/trashed. Batched.
//   restore [account] <msgId...>  undo: out of Trash, re-add INBOX, strip <prefix>/*. Batched.
//   label [account] <name> <msgId...>  add a label (created if missing). Batched.
//   unlabel [account] <name> <msgId...>  remove a label (never created; a missing
//                                 label is a clean no-op). Batched, works in Trash.
//
// A request rejected for rate limiting (429, or 403 rateLimitExceeded) is
// retried with backoff for about two minutes before the command fails.
//
// Env:
//   GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET, plus one refresh-token
//   variable per account as named by "tokenEnv" in the config.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";

// On a network without an IPv6 route, Node tries IPv6 (fails at once) and then
// IPv4, but gives each attempt only 250 ms by default. A connect that takes a
// little longer, e.g. while several commands run in parallel, then fails with
// ETIMEDOUT + EHOSTUNREACH although Gmail is reachable. Two seconds instead
// (Node >= 18.18; an explicit NODE_OPTIONS setting still wins).
if (!/network-family-autoselection-attempt-timeout/.test(process.env.NODE_OPTIONS ?? "")) {
  net.setDefaultAutoSelectFamilyAttemptTimeout?.(2000);
}

function die(msg) {
  console.error(`friday-gmail: ${msg}`);
  process.exit(1);
}

// ---------- config ----------

function expandHome(p) {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

function loadConfig(argv) {
  // --config <file> may appear anywhere; consume it before command dispatch.
  let path = null;
  const i = argv.indexOf("--config");
  if (i >= 0) {
    path = argv[i + 1];
    if (!path) die("--config needs a file path");
    argv.splice(i, 2);
  }
  path ??= process.env.FRIDAY_GMAIL_CONFIG ?? null;
  if (!path) {
    for (const cand of [resolve("friday-gmail.json"), join(homedir(), ".config", "friday-gmail", "config.json")]) {
      if (existsSync(cand)) {
        path = cand;
        break;
      }
    }
  }
  if (!path)
    die(
      "no config found. Pass --config <file>, set FRIDAY_GMAIL_CONFIG, or create ./friday-gmail.json or ~/.config/friday-gmail/config.json (see friday-gmail.example.json)"
    );
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(expandHome(path), "utf8"));
  } catch (e) {
    die(`cannot read config ${path}: ${e.message}`);
  }
  if (!cfg.accounts || typeof cfg.accounts !== "object" || !Object.keys(cfg.accounts).length)
    die(`config ${path} defines no accounts`);
  for (const [k, a] of Object.entries(cfg.accounts)) {
    if (!a.email || !a.tokenEnv) die(`config ${path}: account "${k}" needs both "email" and "tokenEnv"`);
  }
  cfg.labelPrefix ??= "friday";
  cfg.stateDir = expandHome(cfg.stateDir ?? "~/.config/friday-gmail");
  cfg.redirectPort ??= 8479;
  return cfg;
}

const argv = process.argv.slice(2);
// --version needs no config or credentials: it reads the package.json shipped
// next to this file (the npm package always includes it).
if (argv[0] === "--version" || argv[0] === "-v") {
  console.log(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version);
  process.exit(0);
}
const CONFIG = loadConfig(argv);
const ACCOUNTS = CONFIG.accounts;
const LABEL_PREFIX = CONFIG.labelPrefix;
const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const REDIRECT_URI = `http://127.0.0.1:${CONFIG.redirectPort}`;
const STATE_DIR = CONFIG.stateDir;
const STATE_FILE = join(STATE_DIR, "state.json");
const CLIENT_ID = process.env.GMAIL_OAUTH_CLIENT_ID;
const CLIENT_SECRET = process.env.GMAIL_OAUTH_CLIENT_SECRET;

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function writeState(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

function account(key) {
  const a = ACCOUNTS[key];
  if (!a) die(`unknown account "${key}" (known: ${Object.keys(ACCOUNTS).join(", ")})`);
  return a;
}

// Pull the account key off the front of the args. With exactly one configured
// account the key may be omitted entirely.
function takeAccount(args, usage) {
  if (args[0] && ACCOUNTS[args[0]]) return [args[0], args.slice(1)];
  const keys = Object.keys(ACCOUNTS);
  if (keys.length === 1) return [keys[0], args];
  return [die(`first argument must be an account (${keys.join(", ")}). Usage: ${usage}`), []];
}

function b64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeB64url(s) {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function rfc2047(s) {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
}

// Split an address list on top-level commas, honoring quoted display names and
// <addr-spec> so a comma inside "Doe, John" <..> doesn't split the address.
function splitAddresses(list) {
  const out = [];
  let cur = "", inQuote = false, inAngle = false;
  for (const ch of list) {
    if (ch === '"' && !inAngle) inQuote = !inQuote;
    else if (ch === "<" && !inQuote) inAngle = true;
    else if (ch === ">" && !inQuote) inAngle = false;
    if (ch === "," && !inQuote && !inAngle) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// Lower-cased bare addr-specs from an address list header ("A <a@x>, b@y").
function addrSpecs(list) {
  return splitAddresses(list || "")
    .map((a) => (a.match(/<([^>]*)>/)?.[1] ?? a).trim().toLowerCase())
    .filter((a) => a.includes("@"));
}

// A forward's subject (English Fwd:/Fw:, German WG:).
const FORWARD_SUBJECT = /^\s*(fwd?|wg)\s*:/i;

// This mailbox's own addresses: the account address plus its Gmail send-as
// aliases, lower-cased. Falls back to the account address alone if the alias
// list cannot be read, so drafting never fails on it.
async function ownAddresses(key) {
  const own = new Set([account(key).email.toLowerCase()]);
  try {
    // Not via api(): that exits on an HTTP error, and this lookup is best effort.
    const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs", {
      headers: { authorization: `Bearer ${await accessToken(key)}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) for (const s of (await res.json()).sendAs ?? []) if (s.sendAsEmail) own.add(s.sendAsEmail.toLowerCase());
  } catch {}
  return own;
}

// Encode the display-name part of each address as RFC 2047, leaving the
// addr-spec untouched. A non-ASCII display name written raw into a To/Cc header
// renders as mojibake (e.g. "Jeglič" -> "JegliÄ"). Pure-ASCII names keep their
// existing form, including any RFC 5322 quoting.
function encodeAddressList(list) {
  return splitAddresses(list)
    .map((a) => a.trim())
    .filter(Boolean)
    .map((addr) => {
      const m = addr.match(/^(.*?)\s*<([^>]*)>$/);
      if (!m) return addr; // bare addr-spec, already ASCII
      const rawName = m[1].trim();
      const email = m[2].trim();
      if (!rawName) return `<${email}>`;
      if (/^[\x20-\x7e]*$/.test(rawName)) return `${rawName} <${email}>`;
      // An encoded-word must not sit inside a quoted-string, so strip any
      // surrounding quotes before encoding.
      return `${rfc2047(rawName.replace(/^"(.*)"$/, "$1"))} <${email}>`;
    })
    .join(", ");
}

// ---------- OAuth ----------

async function tokenPost(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) die(`token endpoint: ${res.status} ${JSON.stringify(body)}`);
  return body;
}

const accessTokens = {};
async function accessToken(key) {
  if (accessTokens[key]) return accessTokens[key];
  const refresh = process.env[account(key).tokenEnv];
  if (!refresh) die(`${account(key).tokenEnv} not set. Run auth-url/auth-exchange for "${key}" first`);
  const body = await tokenPost({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    refresh_token: refresh,
    grant_type: "refresh_token",
  });
  accessTokens[key] = body.access_token;
  return body.access_token;
}

function cmdAuthUrl(key) {
  const a = account(key);
  const verifier = b64url(randomBytes(32));
  const state = readState();
  state.pkce_verifier = verifier;
  writeState(state);
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    login_hint: a.email,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
  });
  console.log(`Open this URL in a browser and sign in as ${a.email}:\n\n${url}\n`);
  console.log(
    `After consenting you'll land on a dead ${REDIRECT_URI}/?code=... page.\nCopy that full URL from the address bar and run: friday-gmail auth-exchange '<url>'`
  );
}

async function cmdAuthExchange(pasted) {
  if (!pasted) die("pass the redirect URL (or bare code)");
  let code = pasted;
  if (pasted.includes("code=")) code = new URL(pasted).searchParams.get("code");
  const verifier = readState().pkce_verifier;
  if (!verifier) die("no PKCE verifier in state. Run auth-url first");
  const body = await tokenPost({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
  });
  if (!body.refresh_token) die(`no refresh_token in response: ${JSON.stringify(body)}`);
  // Confirm which mailbox this token actually belongs to before storing it.
  const prof = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { authorization: `Bearer ${body.access_token}` },
    signal: AbortSignal.timeout(30_000),
  }).then((r) => r.json());
  const match = Object.entries(ACCOUNTS).find(([, a]) => a.email === prof.emailAddress);
  console.log(JSON.stringify({ email: prof.emailAddress, account: match?.[0] ?? null, token_env: match?.[1].tokenEnv ?? null, refresh_token: body.refresh_token }));
}

// ---------- Gmail API ----------

// Waits between retries of a rate-limited request. Gmail's per-user quota is
// enforced per second and per minute, so the schedule reaches past a minute
// (about two minutes in total) before giving up.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 32000, 60000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 429, or 403 with reason rateLimitExceeded / userRateLimitExceeded. Other
// 403s (permissions, daily quota) are not worth retrying.
function rateLimitReason(status, text) {
  if (status === 429) return "429";
  if (status !== 403) return null;
  try {
    const reasons = (JSON.parse(text).error?.errors ?? []).map((e) => e.reason);
    return reasons.find((r) => r === "rateLimitExceeded" || r === "userRateLimitExceeded") ?? null;
  } catch {
    return null;
  }
}

// opts.notFound: the message to die with on a 404 (or a 400 for a malformed
// id) instead of the raw API error. opts.missingOk: return null on those instead.
// opts.refusedOk: return REFUSED on a 400 (Gmail refusing the request as asked).
const REFUSED = Symbol("refused");
async function api(key, path, { notFound, missingOk, refusedOk, ...opts } = {}) {
  const token = await accessToken(key);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
      ...opts,
      headers: {
        authorization: `Bearer ${token}`,
        ...(opts.body ? { "content-type": "application/json" } : {}),
        ...opts.headers,
      },
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (res.ok) return text ? JSON.parse(text) : null;
    if (res.status === 400 && refusedOk) return REFUSED;
    if (res.status === 404 || res.status === 400) {
      if (missingOk) return null;
      if (notFound) die(`${notFound} (${res.status})`);
    }
    // A rate-limited request was rejected, not executed, so retrying is safe
    // for POSTs too.
    const reason = rateLimitReason(res.status, text);
    if (!reason || attempt >= RETRY_DELAYS_MS.length) die(`${path}: ${res.status} ${text}`);
    const retryAfter = Number(res.headers.get("retry-after")) * 1000 || 0;
    const wait = Math.max(RETRY_DELAYS_MS[attempt], retryAfter) + Math.floor(Math.random() * 500);
    console.error(`friday-gmail: rate limited (${reason}) on ${path.split("?")[0]}, retry ${attempt + 1}/${RETRY_DELAYS_MS.length} in ${(wait / 1000).toFixed(1)}s`);
    await sleep(wait);
  }
}

function header(msg, name) {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

const labelCache = {};
async function labelMap(key) {
  if (!labelCache[key]) {
    const { labels } = await api(key, "labels");
    labelCache[key] = Object.fromEntries(labels.map((l) => [l.name, l.id]));
  }
  return labelCache[key];
}

// Label id by name, without creating it. Gmail label names are unique
// regardless of case, so fall back to a case-insensitive match.
async function existingLabelId(key, name) {
  const map = await labelMap(key);
  if (map[name]) return map[name];
  const lower = name.toLowerCase();
  return Object.entries(map).find(([n]) => n.toLowerCase() === lower)?.[1] ?? null;
}

async function labelId(key, name) {
  await labelMap(key);
  if (!labelCache[key][name]) {
    const created = await api(key, "labels", {
      method: "POST",
      body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }),
    });
    labelCache[key][name] = created.id;
  }
  return labelCache[key][name];
}

// Apply one label change to many messages: deduplicated ids, one
// messages.batchModify per 1000 (the API maximum) instead of one modify per
// message, which keeps large runs inside the per-user quota. Works on messages
// in Trash too. Returns the number of distinct ids; with refusedOk, REFUSED if
// Gmail refuses the change (a 400) instead of failing.
async function batchModify(key, ids, change, { refusedOk } = {}) {
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 1000) {
    const r = await api(key, "messages/batchModify", {
      method: "POST",
      body: JSON.stringify({ ids: unique.slice(i, i + 1000), ...change }),
      refusedOk,
    });
    if (r === REFUSED) return REFUSED;
  }
  return unique.length;
}

async function cmdInbox(key, args) {
  const maxIdx = args.indexOf("--max");
  const max = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 50;
  let pageToken;
  let fetched = 0;
  do {
    const q = new URLSearchParams({ labelIds: "INBOX", maxResults: String(Math.min(max - fetched, 100)) });
    if (pageToken) q.set("pageToken", pageToken);
    const page = await api(key, `messages?${q}`);
    for (const { id } of page.messages ?? []) {
      const m = await api(key, `messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Reply-To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=List-Unsubscribe&metadataHeaders=Message-ID`);
      // Deep link that opens the right account and exact message in Gmail web/app.
      const mid = header(m, "Message-ID").replace(/^<|>$/g, "");
      console.log(
        JSON.stringify({
          id: m.id,
          threadId: m.threadId,
          from: header(m, "From"),
          to: header(m, "To"),
          cc: header(m, "Cc"),
          reply_to: header(m, "Reply-To"),
          subject: header(m, "Subject"),
          date: header(m, "Date"),
          list_unsubscribe: header(m, "List-Unsubscribe") ? true : false,
          labels: m.labelIds ?? [],
          snippet: m.snippet ?? "",
          link: mid ? `https://mail.google.com/mail/?authuser=${account(key).email}#search/rfc822msgid:${encodeURIComponent(mid)}` : `https://mail.google.com/mail/?authuser=${account(key).email}#all/${m.id}`,
        })
      );
      fetched++;
    }
    pageToken = page.nextPageToken;
  } while (pageToken && fetched < max);
}

const SEARCH_METADATA = "format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Reply-To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID";

// The JSON line `search` and `meta` print for one format=metadata message.
function searchLine(key, m) {
  // Deep link that opens the right account and exact message in Gmail web/app.
  const mid = header(m, "Message-ID").replace(/^<|>$/g, "");
  return JSON.stringify({
    id: m.id,
    threadId: m.threadId,
    from: header(m, "From"),
    to: header(m, "To"),
    cc: header(m, "Cc"),
    reply_to: header(m, "Reply-To"),
    subject: header(m, "Subject"),
    date: header(m, "Date"),
    labels: m.labelIds ?? [],
    snippet: m.snippet ?? "",
    link: mid ? `https://mail.google.com/mail/?authuser=${account(key).email}#search/rfc822msgid:${encodeURIComponent(mid)}` : `https://mail.google.com/mail/?authuser=${account(key).email}#all/${m.id}`,
  });
}

// --ids: just {id, threadId} straight from the list pages (500 per page, the
// API maximum), no request per message. Callers that cache metadata use this
// plus `meta` for the ids they have not seen.
async function cmdSearch(key, args) {
  const q = args[0];
  if (!q || q.startsWith("--")) die("usage: search [account] <gmail-query> [--max N] [--ids]");
  const idsOnly = args.includes("--ids");
  const maxIdx = args.indexOf("--max");
  const max = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 25;
  let pageToken;
  let fetched = 0;
  do {
    const params = new URLSearchParams({ q, maxResults: String(Math.min(max - fetched, idsOnly ? 500 : 100)) });
    if (pageToken) params.set("pageToken", pageToken);
    const page = await api(key, `messages?${params}`);
    for (const { id, threadId } of page.messages ?? []) {
      if (fetched >= max) break;
      console.log(idsOnly ? JSON.stringify({ id, threadId }) : searchLine(key, await api(key, `messages/${id}?${SEARCH_METADATA}`)));
      fetched++;
    }
    pageToken = page.nextPageToken;
  } while (pageToken && fetched < max);
}

// The search line for each id, in the order given. An id that no longer exists
// (deleted, or never valid) is skipped with a note on stderr.
async function cmdMeta(key, ids) {
  for (const id of ids) {
    const m = await api(key, `messages/${encodeURIComponent(id)}?${SEARCH_METADATA}`, { missingOk: true });
    if (m) console.log(searchLine(key, m));
    else console.error(`friday-gmail: meta: message ${id} not found in ${key}, skipped`);
  }
}

function walkParts(payload, out) {
  if (!payload) return;
  const { mimeType, body, parts, filename } = payload;
  if (filename && body?.attachmentId) {
    // Inline parts (a signature logo, a pasted screenshot) carry a Content-ID the
    // HTML references as cid:...; a client shows those in the body, not as files.
    // An explicit "attachment" disposition still wins: Gmail gives every ordinary
    // attachment a Content-ID (<f_...>) too.
    const partHeader = (name) => payload.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
    const contentId = partHeader("content-id").trim().replace(/^<|>$/g, "");
    const disposition = partHeader("content-disposition").trim().split(";")[0].trim().toLowerCase();
    const inline = disposition === "inline" || (disposition !== "attachment" && contentId !== "");
    out.attachments.push({ filename, mimeType, size: body.size, attachmentId: body.attachmentId, contentId, inline });
  } else if (mimeType === "text/plain" && body?.data) {
    out.text += decodeB64url(body.data).toString("utf8");
  } else if (mimeType === "text/html" && body?.data) {
    out.html += decodeB64url(body.data).toString("utf8");
  }
  for (const p of parts ?? []) walkParts(p, out);
}

// The one inline markup a draft body supports: **bold** within a single line.
// <b> in the HTML part; the text/plain part keeps the words without asterisks.
const BOLD = /\*\*([^*\n]+?)\*\*/g;

// Plain-text draft body -> HTML the way a mail editor (Spark, Gmail) structures it:
// text runs in a <div> with <br> line breaks, "1." / "2)" lines as a real <ol>,
// "-" / "*" / "•" lines as a <ul> (indented lines continue the previous item), and
// a blank line after a list as a spacer <div>. Real lists give the hanging indent
// that wrapped numbered lines need; "1." as plain text wraps back to the margin.
// A blank line between two items of the same list does not end it (numbered
// items must continue the count). **bold** (see BOLD) works on every line.
// Drops HTML comments, keeping Outlook conditional comments (used for --sig in cmdDraft).
function stripHtmlComments(html) {
  return html.replace(/<!--(?!\[if|<!\[endif|>)[\s\S]*?-->/g, "");
}

function bodyToHtml(body) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const fmt = (s) => esc(s).replace(BOLD, "<b>$1</b>");
  const OL = /^\s*(\d+)[.)]\s+(.*)$/, UL = /^\s*[-*•]\s+(.*)$/;
  // Pass 1: group lines into text, list and blank blocks.
  const blocks = [];
  for (const raw of body.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    let last = blocks[blocks.length - 1];
    const ol = line.match(OL), ul = !ol && line.match(UL);
    if (ol || ul) {
      const type = ol ? "ol" : "ul";
      // "1. a" + blank + "2. b": drop the blank and keep the list going.
      const prev = blocks[blocks.length - 2];
      if (last?.type === "blank" && prev?.type === type &&
          (type === "ul" || Number(ol[1]) === prev.start + prev.items.length)) {
        blocks.pop();
        last = prev;
      }
      if (last?.type !== type) blocks.push({ type, start: ol ? Number(ol[1]) : 1, items: [], raw: [] });
      const list = blocks[blocks.length - 1];
      list.items.push([ol ? ol[2] : ul[1]]);
      list.raw.push(line.trim());
    } else if (line !== "" && /^\s/.test(raw) && (last?.type === "ol" || last?.type === "ul")) {
      last.items[last.items.length - 1].push(line.trim()); // indented continuation
      last.raw.push(line.trim());
    } else if (line === "") {
      blocks.push({ type: "blank" });
    } else if (last?.type === "text") {
      last.lines.push(line.trim());
    } else {
      blocks.push({ type: "text", lines: [line.trim()] });
    }
  }
  // A lone "1. Oktober passt uns" is a sentence, not a list, and a lone "- Nick"
  // is a sign-off: a single-item list of either kind stays text.
  for (const [i, b] of blocks.entries()) {
    if ((b.type === "ol" || b.type === "ul") && b.items.length === 1) blocks[i] = { type: "text", lines: b.raw };
  }
  // Pass 2: emit. Blank-line breaks inside a text run become a double <br>, like Spark.
  const out = [];
  let run = [], blank = false, afterList = false;
  const flush = () => { if (run.length) out.push(`<div>${run.map(fmt).join("<br>\n")}</div>`); run = []; };
  for (const b of blocks) {
    if (b.type === "blank") { blank = true; continue; }
    if (b.type === "text") {
      if (run.length && blank) run.push("");
      else if (!run.length && afterList && blank) out.push("<div>&#160;</div>");
      run.push(...b.lines);
      afterList = false;
    } else {
      flush();
      const start = b.type === "ol" && b.start !== 1 ? ` start="${b.start}"` : "";
      out.push(`<${b.type}${b.type === "ol" ? ' type="1"' : ""}${start}>\n` +
        b.items.map((it) => `<li>${it.map(fmt).join("<br>\n")}</li>`).join("\n") + `\n</${b.type}>`);
      afterList = true;
    }
    blank = false;
  }
  flush();
  return out.join("\n");
}

// One format=full message as the JSON line `get` and `thread` print.
function messageLine(m, withHtml) {
  const out = { text: "", html: "", attachments: [] };
  walkParts(m.payload, out);
  // Prefer plain text; fall back to crudely de-tagged HTML.
  const body = out.text || out.html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return JSON.stringify({
    id: m.id,
    threadId: m.threadId,
    from: header(m, "From"),
    to: header(m, "To"),
    cc: header(m, "Cc"),
    reply_to: header(m, "Reply-To"),
    subject: header(m, "Subject"),
    date: header(m, "Date"),
    labels: m.labelIds ?? [],
    body: body.slice(0, 20_000),
    // --html: the raw HTML part too, e.g. to see how a human reformatted a draft.
    html: withHtml ? out.html.slice(0, 100_000) : undefined,
    attachments: out.attachments,
  });
}

async function cmdGet(key, msgId, withHtml) {
  console.log(messageLine(await api(key, `messages/${msgId}?format=full`), withHtml));
}

// A whole conversation, oldest message first. threads.get is a plain read: it
// changes no labels and does not mark anything as read.
async function cmdThread(key, threadId, withHtml, all) {
  const t = await api(key, `threads/${encodeURIComponent(threadId)}?format=full`, {
    notFound: `thread ${threadId}: not found in ${key} (${ACCOUNTS[key].email})`,
  });
  const messages = (t.messages ?? [])
    .map((m, i) => ({ m, i }))
    .sort((a, b) => Number(a.m.internalDate ?? 0) - Number(b.m.internalDate ?? 0) || a.i - b.i)
    .map(({ m }) => m);
  const shown = all ? messages : messages.filter((m) => !(m.labelIds ?? []).some((l) => l === "TRASH" || l === "SPAM"));
  for (const m of shown) console.log(messageLine(m, withHtml));
  if (messages.length && !shown.length) {
    console.error(`friday-gmail: all ${messages.length} messages of thread ${threadId} are in Trash or Spam; pass --all to show them`);
  }
}

async function cmdAttachment(key, msgId, attachmentId, outPath) {
  if (!outPath) die("usage: attachment [account] <msgId> <attachmentId> <outPath>");
  const att = await api(key, `messages/${msgId}/attachments/${attachmentId}`);
  writeFileSync(outPath, decodeB64url(att.data));
  console.log(JSON.stringify({ written: outPath, bytes: att.size }));
}

// The --sig signature for the text/plain part, which would otherwise end at the
// sign-off with no name: a text-only client, a preview or a notification showed
// none, and Gmail's drafts.send sends the draft as stored, so no composer rebuilds
// it. <sig>.txt next to the HTML file is used as it is; else the HTML's text: one
// line per block, a link whose text is not its address as "text: address", and
// the pictograms before the contact lines (✉, 🌐, a two-letter logo followed by
// two non-breaking spaces) left out.
function plainSignature(sigFile) {
  const txt = sigFile.replace(/\.html?$/i, "") + ".txt";
  if (txt !== sigFile && existsSync(txt)) return readFileSync(txt, "utf8").trim();
  return signatureText(readFileSync(sigFile, "utf8"));
}

function signatureText(html) {
  // a code point out of range is left as written, not thrown on (it would stop the draft)
  const char = (n, raw) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw);
  const decode = (t) => t
    .replace(/&#x([0-9a-f]+);/gi, (raw, h) => char(parseInt(h, 16), raw))
    .replace(/&#(\d+);/g, (raw, d) => char(Number(d), raw))
    .replace(/&nbsp;/gi, "\u00a0").replace(/&quot;/gi, '"').replace(/&(#39|apos);/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
  const text = (h) => decode(h.replace(/<[^>]*>/g, " ")).replace(/[\s\u00a0]+/g, " ").trim();
  const bare = (u) => u.toLowerCase().replace(/^[a-z]+:(\/\/)?/, "").replace(/^www\./, "").replace(/\/+$/, "");
  let h = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    // what the HTML hides (display:none, Outlook's mso-hide:all) stays out of the text too
    .replace(/<(\w+)\b[^>]*style\s*=\s*"[^"]*(?:display\s*:\s*none|mso-hide\s*:\s*all)[^"]*"[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/\s*\n\s*/g, " ")  // the file's own line breaks are layout, not text
    // an icon: a span with one or two characters (or one entity) before two non-breaking spaces
    .replace(/<span\b[^>]*>\s*(?:[^<\s]{1,2}|&#?\w+;)\s*<\/span>\s*(?:&nbsp;|&#160;|\u00a0){2,}/gi, "")
    .replace(/<a\b[^>]*?href\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/a\s*>/gi, (_, href, inner) => {
      const t = text(inner), u = decode(href);
      if (!/^https?:/i.test(u)) return t;
      if (!t) return u;
      return bare(u).includes(bare(t)) ? t : `${t}: ${u}`;
    })
    .replace(/<span\b[^>]*display\s*:\s*block[^>]*>([\s\S]*?)<\/span\s*>/gi, "$1<br>")
    .replace(/<br\b[^>]*>|<\/(p|div|tr|li|table|h[1-6])\s*>/gi, "\n");
  return h.split("\n").map(text)
    .map((l) => l.replace(/^(?:(?![©®™])[\p{Extended_Pictographic}\uFE0F]\s*)+/u, ""))
    .filter(Boolean).join("\n");
}

async function cmdDraft(key, args) {
  const emailFile = args[0];
  if (!emailFile || emailFile.startsWith("--")) die("usage: draft [account] <emailFile> [--sig <htmlFile>] [--reply <msgId>] [attachmentPath...]");
  // Parse the rest: --sig <file> selects an HTML signature; --reply <msgId> threads
  // the draft into that message's conversation; everything else is an attachment path.
  let sigFile = null;
  let replyMsgId = null;
  const attachments = [];
  const rest = args.slice(1);
  for (let j = 0; j < rest.length; j++) {
    if (rest[j] === "--sig") sigFile = rest[++j];
    else if (rest[j] === "--reply") replyMsgId = rest[++j];
    else attachments.push(rest[j]);
  }

  const src = readFileSync(emailFile, "utf8");
  const lines = src.split(/\r?\n/);
  let to = "", cc = "", subject = "", i = 0;
  for (; i < lines.length; i++) {
    if (lines[i].trim() === "") { i++; break; }
    const m = lines[i].match(/^(To|An|Cc|Kopie|Subject|Betreff):\s*(.*)$/i);
    if (!m) break;
    const k = m[1].toLowerCase();
    if (k === "to" || k === "an") to = m[2].trim();
    else if (k === "cc" || k === "kopie") cc = m[2].trim();
    else if (k === "subject" || k === "betreff") subject = m[2].trim();
  }
  if (!to) die("no To:/An: header found in email file");
  const body = lines.slice(i).join("\n");

  const CRLF = "\r\n";
  // When replying, pull the target message's threadId + Message-ID/References so Gmail
  // stitches the draft into the existing conversation instead of starting a new one.
  let threadId = null;
  let replyHeaders = "";
  let notIncluded = [];
  if (replyMsgId) {
    const rm = await api(key, `messages/${replyMsgId}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=To&metadataHeaders=Cc`);
    threadId = rm.threadId;
    const mid = header(rm, "Message-ID");
    const refs = header(rm, "References");
    if (mid) {
      replyHeaders =
        `In-Reply-To: ${mid}${CRLF}` +
        `References: ${(refs ? refs + " " : "") + mid}${CRLF}`;
    }
    // Everyone on the original (reply target + To + Cc), minus this mailbox, who is
    // not on the draft. Not added automatically (reply vs reply-all is a human call),
    // but reported so a dropped Cc never goes unnoticed. Skipped for a forward
    // (Fwd:/Fw:/WG: subject): leaving the original recipients off is its purpose.
    if (!FORWARD_SUBJECT.test(subject)) {
      const own = await ownAddresses(key);
      const isOwn = (a) => own.has(a) || own.has(a.replace(/\+[^@]*@/, "@"));
      const onDraft = new Set([...addrSpecs(to), ...addrSpecs(cc)]);
      const original = [
        ...addrSpecs(header(rm, "Reply-To") || header(rm, "From")),
        ...addrSpecs(header(rm, "To")),
        ...addrSpecs(header(rm, "Cc")),
      ];
      notIncluded = [...new Set(original)].filter((a) => !isOwn(a) && !onDraft.has(a));
      if (notIncluded.length)
        console.error(`friday-gmail: warning: on the original message but not on this draft: ${notIncluded.join(", ")}`);
    }
  }
  const encSubject = /[^\x00-\x7F]/.test(subject)
    ? `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`
    : subject;
  const wrap = (b64) => b64.replace(/(.{76})/g, `$1${CRLF}`);
  const b64buf = (s) => Buffer.from(s, "utf8").toString("base64");
  // **bold** (see BOLD) loses its asterisks in the text/plain part, so a
  // text-only client shows a clean line instead of literal stars.
  const plainBody = body.replace(BOLD, "$1");
  const mkBoundary = (p) => `==${p}_${b64url(randomBytes(9))}==`;

  // Build the body section: ALWAYS a multipart/alternative carrying a text/plain
  // fallback plus a text/html version (see bodyToHtml: paragraphs and real lists),
  // so the layout survives when the draft is opened in an HTML mail editor. (A
  // plain-text-only draft has its bare newlines collapsed into one run-on block by
  // some editors, so we never emit that form.) --sig appends an optional HTML signature.
  // HTML comments come out of the signature: a recipient's client can show them as
  // text when it quotes the mail (a signature file's own notes went out this way).
  // Outlook conditional comments (<!--[if mso]>, <!--<![endif]-->, <!-->) stay.
  const sig = sigFile ? stripHtmlComments(readFileSync(sigFile, "utf8")) : "";
  const htmlDoc =
    `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#333333;line-height:1.5;">` +
    bodyToHtml(body) + (sig ? `<br>${sig}` : "") + `</body></html>`;
  // the signature in the text part too, after the usual "-- " line (unless it has its own)
  const sigText = sigFile ? plainSignature(sigFile) : "";
  const plainText = sigText
    ? `${plainBody.replace(/\s+$/, "")}\n\n${/^--\s*(\n|$)/.test(sigText) ? "" : "-- \n"}${sigText}\n`
    : plainBody;
  const altB = mkBoundary("alt");
  const altBytes = Buffer.from(
    `--${altB}${CRLF}Content-Type: text/plain; charset="UTF-8"${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}` + wrap(b64buf(plainText)) + CRLF +
    `--${altB}${CRLF}Content-Type: text/html; charset="UTF-8"${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}` + wrap(b64buf(htmlDoc)) + CRLF +
    `--${altB}--${CRLF}`, "utf8");
  const bodySection = { ct: `multipart/alternative; boundary="${altB}"`, bytes: altBytes, multipart: true };

  // Assemble: wrap in multipart/mixed when there are attachments, else send the body section directly.
  let headers, payload;
  if (attachments.length) {
    const mixB = mkBoundary("mix");
    const chunks = [];
    let bodyHdr = `--${mixB}${CRLF}Content-Type: ${bodySection.ct}${CRLF}`;
    if (!bodySection.multipart) bodyHdr += `Content-Transfer-Encoding: ${bodySection.cte}${CRLF}`;
    chunks.push(Buffer.from(bodyHdr + CRLF, "utf8"), bodySection.bytes);
    for (const p of attachments) {
      const data = readFileSync(p);
      const fname = p.split("/").pop();
      chunks.push(Buffer.from(
        `--${mixB}${CRLF}Content-Type: application/octet-stream; name="${fname}"${CRLF}` +
        `Content-Transfer-Encoding: base64${CRLF}Content-Disposition: attachment; filename="${fname}"${CRLF}${CRLF}` +
        wrap(data.toString("base64")) + CRLF, "utf8"));
    }
    chunks.push(Buffer.from(`--${mixB}--${CRLF}`, "utf8"));
    headers = `Content-Type: multipart/mixed; boundary="${mixB}"${CRLF}`;
    payload = Buffer.concat(chunks);
  } else {
    headers = `Content-Type: ${bodySection.ct}${CRLF}`;
    if (!bodySection.multipart) headers += `Content-Transfer-Encoding: ${bodySection.cte}${CRLF}`;
    payload = bodySection.bytes;
  }

  const top = Buffer.concat([
    Buffer.from(`To: ${encodeAddressList(to)}${CRLF}${cc ? `Cc: ${encodeAddressList(cc)}${CRLF}` : ""}From: ${account(key).email}${CRLF}Subject: ${encSubject}${CRLF}MIME-Version: 1.0${CRLF}${replyHeaders}${headers}${CRLF}`, "utf8"),
    payload,
  ]);
  const message = { raw: b64url(top) };
  if (threadId) message.threadId = threadId;
  const res = await api(key, "drafts", { method: "POST", body: JSON.stringify({ message }) });
  console.log(JSON.stringify({
    draftId: res.id,
    to, cc: cc || undefined, subject,
    html: true,
    threadId,
    not_included: notIncluded.length ? notIncluded : undefined,
    attachments: attachments.map((p) => p.split("/").pop()),
    open: `https://mail.google.com/mail/?authuser=${account(key).email}#drafts`,
  }));
}

// ---------- main ----------

if (!CLIENT_ID || !CLIENT_SECRET) die("GMAIL_OAUTH_CLIENT_ID / GMAIL_OAUTH_CLIENT_SECRET not set");
const [cmd, ...args] = argv;

if (cmd === "count") {
  for (const k of Object.keys(ACCOUNTS)) {
    const l = await api(k, "labels/INBOX");
    console.log(`${k}\t${ACCOUNTS[k].email}\tinbox messages=${l.messagesTotal} threads=${l.threadsTotal} unread=${l.messagesUnread}`);
  }
} else if (cmd === "accounts") {
  for (const [k, a] of Object.entries(ACCOUNTS)) console.log(`${k}\t${a.email}\t${process.env[a.tokenEnv] ? "token OK" : "NO TOKEN"}`);
} else if (cmd === "auth-url") {
  const [key] = takeAccount(args, "auth-url [account]");
  cmdAuthUrl(key);
} else if (cmd === "auth-exchange") await cmdAuthExchange(args[0]);
else if (cmd === "inbox") {
  const [key, rest] = takeAccount(args, "inbox [account] [--max N]");
  await cmdInbox(key, rest);
} else if (cmd === "search") {
  const [key, rest] = takeAccount(args, "search [account] <gmail-query> [--max N] [--ids]");
  await cmdSearch(key, rest);
} else if (cmd === "meta") {
  const [key, ids] = takeAccount(args, "meta [account] <msgId...>");
  if (!ids.length) die("usage: meta [account] <msgId...>");
  await cmdMeta(key, ids);
} else if (cmd === "get") {
  const [key, rest] = takeAccount(args, "get [account] <msgId> [--html]");
  const withHtml = rest.includes("--html");
  const ids = rest.filter((a) => a !== "--html");
  await cmdGet(key, ids[0] ?? die("usage: get [account] <msgId> [--html]"), withHtml);
} else if (cmd === "thread") {
  const usage = "thread [account] <threadId> [--html] [--all]";
  const [key, rest] = takeAccount(args, usage);
  const ids = rest.filter((a) => a !== "--html" && a !== "--all");
  if (ids.length !== 1) die(`usage: ${usage}`);
  await cmdThread(key, ids[0], rest.includes("--html"), rest.includes("--all"));
} else if (cmd === "attachment") {
  const [key, rest] = takeAccount(args, "attachment [account] <msgId> <attachmentId> <outPath>");
  await cmdAttachment(key, rest[0], rest[1], rest[2]);
} else if (cmd === "draft") {
  const [key, rest] = takeAccount(args, "draft [account] <emailFile> [--sig <htmlFile>] [--reply <msgId>] [attachmentPath...]");
  await cmdDraft(key, rest);
} else if (cmd === "drafts") {
  // List existing drafts (id, thread, subject) so a stale draft can be found and discarded.
  const [key, rest] = takeAccount(args, "drafts [account] [--max N]");
  const maxIdx = rest.indexOf("--max");
  const max = maxIdx >= 0 ? Number(rest[maxIdx + 1]) : 20;
  const list = await api(key, `drafts?maxResults=${max}`);
  for (const d of list.drafts ?? []) {
    const m = await api(key, `messages/${d.message.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=To`);
    console.log(JSON.stringify({ draft_id: d.id, message_id: d.message.id, thread_id: d.message.threadId, to: header(m, "To"), subject: header(m, "Subject") }));
  }
} else if (cmd === "draft-discard") {
  // Discards an unsent DRAFT (drafts.delete). Messages/threads are never deletable here.
  const [key, rest] = takeAccount(args, "draft-discard [account] <draftId>");
  if (!rest[0]) die("usage: draft-discard [account] <draftId>");
  await api(key, `drafts/${rest[0]}`, { method: "DELETE" });
  console.log(JSON.stringify({ discarded: rest[0] }));
} else if (cmd === "archive") {
  const [key, ids] = takeAccount(args, "archive [account] <msgId...>");
  // One batchModify per 1000 ids, not one modify per message: archiving a
  // conversation of six messages took six requests in a row.
  if (ids.length) {
    const archivedId = await labelId(key, `${LABEL_PREFIX}/archived`);
    await batchModify(key, ids, { addLabelIds: [archivedId], removeLabelIds: ["INBOX"] });
  }
  console.log(`archived ${ids.length}`);
} else if (cmd === "trash") {
  const [key, ids] = takeAccount(args, "trash [account] <msgId...>");
  // Gmail lets an app add the TRASH label itself (its labels guide lists TRASH
  // as manually applicable), so moving to Trash is one batchModify per 1000
  // ids, like archive; messages.trash has no batch form and took one request
  // per message, one after another. Should Gmail refuse the label, each
  // message goes through messages.trash as before.
  if (ids.length) {
    const trashedId = await labelId(key, `${LABEL_PREFIX}/trashed`);
    const moved = await batchModify(key, ids, { addLabelIds: [trashedId, "TRASH"], removeLabelIds: ["INBOX"] }, { refusedOk: true });
    if (moved === REFUSED) {
      await batchModify(key, ids, { addLabelIds: [trashedId] });
      for (const id of new Set(ids)) await api(key, `messages/${id}/trash`, { method: "POST" });
    }
  }
  console.log(`trashed ${ids.length}`);
} else if (cmd === "restore") {
  // Undo a trash or archive: pull it back to the inbox and strip the <prefix>/*
  // action labels, in one batchModify per 1000 ids (removing TRASH from a
  // message that isn't in Trash changes nothing). Should Gmail refuse to take
  // TRASH off that way, each message goes through messages.untrash as before.
  const [key, ids] = takeAccount(args, "restore [account] <msgId...>");
  if (ids.length) {
    const trashedId = await labelId(key, `${LABEL_PREFIX}/trashed`);
    const archivedId = await labelId(key, `${LABEL_PREFIX}/archived`);
    const back = await batchModify(key, ids, { addLabelIds: ["INBOX"], removeLabelIds: ["TRASH", trashedId, archivedId] }, { refusedOk: true });
    if (back === REFUSED) {
      for (const id of new Set(ids)) await api(key, `messages/${id}/untrash`, { method: "POST" });
      await batchModify(key, ids, { addLabelIds: ["INBOX"], removeLabelIds: [trashedId, archivedId] });
    }
  }
  console.log(`restored ${ids.length}`);
} else if (cmd === "label") {
  const [key, rest] = takeAccount(args, "label [account] <name> <msgId...>");
  const [name, ...ids] = rest;
  if (!name || !ids.length) die("usage: label [account] <name> <msgId...>");
  // Reuse an existing label even if its case differs (Gmail would refuse to
  // create "receipts" next to "Receipts"); create it only if there is none.
  const id = (await existingLabelId(key, name)) ?? (await labelId(key, name));
  console.log(`labeled ${await batchModify(key, ids, { addLabelIds: [id] })}`);
} else if (cmd === "unlabel") {
  // Mirror of label. Never creates the label: a missing one means there is
  // nothing to remove.
  const usage = "unlabel [account] <name> <msgId...>";
  const [key, rest] = takeAccount(args, usage);
  const [name, ...ids] = rest;
  if (!name || !ids.length) die(`usage: ${usage}`);
  const id = await existingLabelId(key, name);
  if (!id) {
    console.log(`unlabeled 0: no label "${name}" in ${key}`);
  } else {
    console.log(`unlabeled ${await batchModify(key, ids, { removeLabelIds: [id] })}`);
  }
} else {
  die("usage: accounts | count | auth-url | auth-exchange | inbox | search | meta | get | thread | attachment | draft | drafts | draft-discard | archive | trash | restore | label | unlabel (no send, by design)");
}
