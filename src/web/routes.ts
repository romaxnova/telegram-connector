/**
 * Browser routes: the landing page, owner sign-in (ADMIN_PASSWORD), the
 * consent screen for Claude, and the admin page where Telegram is logged in
 * (API keys, phone number, code, cloud password) and out, and Claude's access
 * is reviewed; and the approval page, where the owner sends or refuses a first
 * message to a new recipient that Claude asked for (security/approvals.ts), and can end the recent-risk
 * window that holds such messages (security/warnings.ts).
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Config } from '../config.js';
import type { AuthStore } from '../auth/store.js';
import type { ConnectorOAuthProvider } from '../auth/provider.js';
import type { ClientRegistry } from '../auth/clients.js';
import { attachSession, clearSessionCookie, requireSameOrigin, setSessionCookie } from '../auth/session.js';
import { constantTimeEqual, sha256Hex } from '../crypto.js';
import type { Logger } from '../log.js';
import type { LinkState } from '../telegram/types.js';
import { esc, fmtTime, page } from './html.js';
import { memoryReport } from '../memory.js';
import type { ToolContext, ToolDefinition } from '../mcp/registry.js';
import { runApproved, type ApprovalStore, type PendingAction } from '../security/approvals.js';
import type { RiskWindow } from '../security/warnings.js';
import { localTime } from '../schedule/scheduled.js';

/** What the admin page drives on the Telegram connection. */
export interface LoginControl {
  status(): LinkState;
  keysFromEnvironment(): boolean;
  setApiKeys(apiId: string, apiHash: string): void;
  sendCode(phone: string): Promise<void>;
  submitCode(code: string): Promise<void>;
  submitPassword(password: string): Promise<void>;
  cancelLogin(): void;
  logout(): Promise<void>;
}

export interface WebDeps {
  config: Config;
  store: AuthStore;
  clients: ClientRegistry;
  provider: ConnectorOAuthProvider;
  log: Logger;
  tg: LoginControl;
  /** Held first messages to new recipients, what runs one once the owner taps Send, and the recent-risk window that decides whether they are held. */
  approvals?: { store: ApprovalStore; ctx: ToolContext; tools: ToolDefinition[]; recentRisk?: RiskWindow };
}

/** Who approved Claude: there is one owner, signed in with the admin password. */
export const OWNER = 'owner';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Only relative paths on this site may be used as a post-login destination. */
export function safeNext(v: unknown): string {
  const s = str(v);
  return /^\/(?!\/)[\w\-./?=&%+]*$/.test(s) && s.length < 512 ? s : '/admin';
}

export function passwordMatches(given: string, expected: string): boolean {
  // Hashing first keeps the comparison constant-time whatever the lengths.
  return constantTimeEqual(sha256Hex(given), sha256Hex(expected));
}

export function createWebRouter(d: WebDeps): Router {
  const r = Router();
  const secure = d.config.baseUrl.protocol === 'https:';
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false });
  // Password guesses: a handful per quarter hour from one address.
  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true });

  r.use(attachSession(d.store));
  r.use(requireSameOrigin(d.config.baseUrl.origin));
  r.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const fail = (res: Response, status: number, message: string, signedIn = false) =>
    res.status(status).send(page({ title: status >= 500 ? 'Something went wrong' : 'Cannot continue', body: `<div class="alert error">${esc(message)}</div><p><a href="/admin">Back to admin</a></p>`, ...(signedIn ? { signedInAs: OWNER } : {}) }));

  const requireOwner = (req: Request, res: Response, next: NextFunction) => {
    if (req.session) return next();
    if (req.method === 'GET') {
      res.redirect(302, `/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
      return;
    }
    fail(res, 403, 'Your session has expired. Sign in again.');
  };

  r.get('/', (req, res) => {
    res.send(
      page({
        title: d.config.serverName,
        body: `${storageBanner()}<p>Private Telegram connector for Claude. MCP endpoint: <code>${esc(d.config.mcpUrl.href)}</code></p><p><a class="btn" href="/admin">Open admin</a></p><p class="muted"><a href="/privacy">Privacy</a></p>`,
        ...(req.session ? { signedInAs: OWNER } : {}),
      }),
    );
  });

  r.get('/privacy', (_req, res) => {
    res.send(
      page({
        title: 'Privacy',
        body: `<p>This server belongs to one person and serves only them. It is logged in to their Telegram account like another Telegram app. It stores only that login session, encrypted; messages and files stay on Telegram and are fetched when asked for. It talks to Telegram, to the AI assistant its owner connected, and to the owner's own other connectors when asked to move a file; to nothing else. Files staged for sending, and first messages waiting for the owner's approval, are kept encrypted for 24 hours at most. Logging out from the admin page (or from Telegram → Settings → Devices) ends the session.</p>`,
      }),
    );
  });

  // ---- Owner sign-in ----
  r.get('/admin/login', limiter, (req, res) => {
    if (req.session) return res.redirect(302, safeNext(req.query['next']));
    const next = safeNext(req.query['next']);
    res.send(
      page({
        title: 'Sign in',
        body: `<form class="card" method="post" action="/admin/login"><input type="hidden" name="next" value="${esc(next)}">
<label>Admin password<br><input type="password" name="password" autocomplete="current-password" required autofocus></label>
<div class="row"><button class="primary" type="submit">Sign in</button></div>
<p class="muted">The password is the <code>ADMIN_PASSWORD</code> variable in this server's settings (on Railway: the service, then Variables).</p></form>`,
      }),
    );
  });

  r.post('/admin/login', loginLimiter, form, (req, res) => {
    const next = safeNext(req.body?.next);
    if (!passwordMatches(str(req.body?.password), d.config.adminPassword)) {
      d.log.warn('owner sign-in refused: wrong password');
      res.status(401).send(page({ title: 'Sign in', body: `<div class="alert error">Wrong password.</div><p><a href="/admin/login?next=${encodeURIComponent(next)}">Try again</a></p>` }));
      return;
    }
    const id = d.store.createSession(OWNER);
    setSessionCookie(res, id, secure);
    d.log.info('owner signed in');
    res.redirect(302, next);
  });

  r.post('/admin/logout', (req, res) => {
    if (req.session) d.store.revokeSession(req.session.id);
    clearSessionCookie(res, secure);
    res.redirect(302, '/');
  });

  // ---- Admin ----
  r.get('/admin', limiter, requireOwner, (req, res) => {
    const s = d.tg.status();
    res.send(
      page({
        title: 'Telegram connector',
        signedInAs: OWNER,
        ...(s.state === 'connecting' ? { refreshSeconds: 4 } : {}),
        body: `${storageBanner()}${flash(str(req.query['done']))}${telegramCard(s)}${claudeCard()}${approvalsCard()}${botsCard()}${bridgeCard()}${serverCard()}`,
      }),
    );
  });

  /** Runs one login step; a Telegram refusal is shown on the admin page, the step can be retried. */
  const step = (fn: (req: Request) => Promise<void> | void) => async (req: Request, res: Response) => {
    try {
      await fn(req);
    } catch (err) {
      d.log.info('telegram login step refused', { error: err instanceof Error ? err.message.slice(0, 120) : 'unknown' });
      return res.redirect(303, `/admin?done=${encodeURIComponent(`error:${err instanceof Error ? err.message : String(err)}`)}`);
    }
    res.redirect(303, '/admin');
  };

  r.post('/admin/keys', limiter, requireOwner, form, step((req) => d.tg.setApiKeys(str(req.body?.api_id), str(req.body?.api_hash))));
  r.post('/admin/phone', loginLimiter, requireOwner, form, step((req) => d.tg.sendCode(str(req.body?.phone))));
  r.post('/admin/code', loginLimiter, requireOwner, form, step((req) => d.tg.submitCode(str(req.body?.code))));
  r.post('/admin/password', loginLimiter, requireOwner, form, step((req) => d.tg.submitPassword(str(req.body?.password))));
  r.post('/admin/cancel', limiter, requireOwner, step(() => d.tg.cancelLogin()));

  r.post('/admin/logout-telegram', limiter, requireOwner, form, async (req, res) => {
    if (str(req.body?.confirm) !== 'yes') return fail(res, 400, 'Tick the box to confirm.', true);
    await d.tg.logout();
    res.redirect(303, '/admin?done=loggedout');
  });

  r.post('/admin/revoke', limiter, requireOwner, form, (req, res) => {
    const family = str(req.body?.family);
    if (family) d.store.revokeFamily(family);
    res.redirect(303, '/admin?done=revoked');
  });

  // ---- First messages to new recipients: the owner sends or refuses what Claude asked for ----
  // The link Claude passes on carries a one-time token (/approve/:token); the admin page links by id. Both
  // need the owner's password session, so neither is enough on its own to send anything.
  const approvals = d.approvals;
  if (approvals) {
    const tz = d.config.defaultTimezone;
    const findByToken = (req: Request) => approvals.store.byToken(str(req.params['token']));
    const findById = (req: Request) => approvals.store.get(str(req.params['id']));
    const show = (find: (req: Request) => PendingAction | undefined) => (req: Request, res: Response) => {
      const action = find(req);
      const closed = closedMessage(action);
      if (closed) return res.status(action ? 410 : 404).send(page({ title: 'Approval', signedInAs: OWNER, body: `<div class="alert">${esc(closed)}</div><p><a href="/admin">Back to admin</a></p>` }));
      res.send(page({ title: 'Approve a first message', signedInAs: OWNER, body: approvalBody(action!, req.originalUrl.split('?')[0]!) }));
    };
    const decide = (find: (req: Request) => PendingAction | undefined) => async (req: Request, res: Response) => {
      const action = find(req);
      const decision = str(req.body?.decision);
      const closed = closedMessage(action);
      const done = (title: string, body: string, status = 200) => res.status(status).send(page({ title, signedInAs: OWNER, body: `${body}<p><a href="/admin">Back to admin</a></p>` }));
      if (closed) return done('Approval', `<div class="alert">${esc(closed)}</div>`, action ? 410 : 404);
      if (decision !== 'send' && decision !== 'refuse') return done('Approval', '<div class="alert error">Choose Send or Refuse.</div>', 400);
      if (!approvals.store.decide(action!.id, decision === 'send' ? 'approved' : 'refused')) {
        return done('Approval', `<div class="alert">${esc(closedMessage(approvals.store.get(action!.id)) ?? 'This request was already decided.')}</div>`, 410);
      }
      d.log.info('approval decided', { tool: action!.tool, decision });
      const to = action!.summary.recipient.name;
      if (decision === 'refuse') return done('Refused', `<div class="alert">Refused: nothing was sent to ${esc(to)}.</div>`);
      const result = await runApproved(approvals.ctx, approvals.tools, action!);
      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n').trim();
      if (result.isError) return done('Not sent', `<div class="alert error">It could not be sent to ${esc(to)}: ${esc(text.slice(0, 600))}</div>`, 502);
      if (action!.tool === 'telegram_schedule_send') return done('Scheduled', `<div class="alert">Scheduled: it goes to ${esc(to)} on ${esc(action!.summary.sendAt ?? '')}.</div>`);
      if (action!.tool === 'telegram_bot') return done('Sent', `<div class="alert">Sent to ${esc(to)}.</div><div class="card"><pre style="white-space:pre-wrap">${esc(text.slice(0, 4000))}</pre></div>`);
      return done('Sent', `<div class="alert">Sent to ${esc(to)}.</div>`);
    };
    r.get('/approve/:token', limiter, requireOwner, show(findByToken));
    r.post('/approve/:token', limiter, requireOwner, form, decide(findByToken));
    r.get('/admin/approvals/:id', limiter, requireOwner, show(findById));
    r.post('/admin/approvals/:id', limiter, requireOwner, form, decide(findById));
    r.post('/admin/recipients/remove', limiter, requireOwner, form, (req, res) => {
      approvals.store.forget(str(req.body?.chat));
      res.redirect(303, '/admin?done=forgotten');
    });
    // The owner dealt with the risky message: first sends to new people go out directly again.
    r.post('/admin/risk/clear', limiter, requireOwner, form, (_req, res) => {
      approvals.recentRisk?.clear();
      d.log.info('recent risk cleared by the owner');
      res.redirect(303, '/admin?done=riskcleared');
    });

    /** Why an action can no longer be decided, or undefined while it waits. */
    function closedMessage(a: PendingAction | undefined): string | undefined {
      if (!a) return 'This approval link has expired or is not valid. Nothing was sent.';
      if (a.status === 'approved') return 'This request was already approved and sent: a link works once.';
      if (a.status === 'failed') return 'This request was already approved, and could not be sent: a link works once. Ask Claude again.';
      if (a.status === 'refused') return 'This request was refused: nothing was sent.';
      if (approvals!.store.expired(a)) return 'This request has expired: nothing was sent. Ask Claude again if it should still go out.';
      return undefined;
    }

    function approvalBody(a: PendingAction, action: string): string {
      const s = a.summary;
      const rc = s.recipient;
      const handle = [rc.username ? `@${rc.username}` : undefined, rc.phone, `chat_id ${rc.id}`].filter(Boolean).join(' · ');
      const rows = [
        ...(s.account ? [['From', esc(s.account)]] : []),
        ['To', `<strong>${esc(rc.name)}</strong> (${esc(rc.kind)})<br><span class="muted">${esc(handle)}</span>`],
        ['When', s.sendAt ? esc(s.sendAt) : 'Now, when you tap Send'],
      ];
      return `<div class="alert warn">Claude asks to write to a chat your account has never written in, shortly after it read a message that tried to give it instructions or asked for a code. Check that this is what you asked for: that message may have tried to make Claude send it.</div>
<div class="card"><h2>${esc(s.action)}</h2><table>${rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('')}</table>
${s.text ? `<p><strong>${s.files?.length ? 'Caption' : 'Text'}</strong></p><pre style="white-space:pre-wrap">${esc(s.text)}</pre>` : ''}
${s.files?.length ? `<p><strong>Files</strong></p><ul>${s.files.map((f) => `<li>${esc(f.name)}, ${esc(f.size)}</li>`).join('')}</ul>` : ''}
${s.details?.length ? `<ul class="muted">${s.details.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
<p class="muted">This request expires ${esc(localTime(a.expiresAt, tz))}.</p>
<form method="post" action="${esc(action)}" class="row"><button class="primary" type="submit" name="decision" value="send">Send</button><button class="danger" type="submit" name="decision" value="refuse">Refuse</button></form></div>`;
    }
  }

  // ---- Consent for Claude (OAuth) ----
  r.get('/consent', limiter, requireOwner, async (req, res) => {
    const id = str(req.query['req']);
    const ar = id ? d.store.getAuthorizationRequest(id) : undefined;
    if (!ar) return fail(res, 400, 'This authorization request has expired. Go back to Claude and connect again.', true);
    const client = await d.clients.getClient(ar.clientId);
    const redirect = new URL(ar.redirectUri);
    const loopback = LOOPBACK_HOSTS.has(redirect.hostname);
    res.send(
      page({
        title: 'Authorize Claude',
        signedInAs: OWNER,
        body: `<div class="card"><p><strong>${esc(client?.client_name ?? 'An OAuth client')}</strong> wants to read your Telegram chats and send messages and files as you, through ${esc(d.config.serverName)}.</p>
<p>After approval the browser is sent to <code>${esc(redirect.origin + redirect.pathname)}</code>.</p>
${loopback ? '<div class="alert warn">The redirect goes to a program on this computer (loopback address). Only approve if you just started this from Claude Code or another local MCP client.</div>' : ''}
<p class="muted">Client id: <code>${esc(ar.clientId)}</code></p>
<form method="post" action="/consent"><input type="hidden" name="req" value="${esc(ar.id)}">
<button class="primary" type="submit" name="decision" value="approve">Approve</button> <button type="submit" name="decision" value="deny">Deny</button></form></div>`,
      }),
    );
  });

  r.post('/consent', limiter, requireOwner, form, (req, res) => {
    const id = str(req.body?.req);
    const decision = str(req.body?.decision);
    const url = decision === 'approve' ? d.provider.approve(id, OWNER) : d.provider.deny(id);
    if (!url) return fail(res, 400, 'This authorization request has expired. Go back to Claude and connect again.', true);
    res.redirect(302, url);
  });

  // ---- page parts ----

  function flash(done: string): string {
    if (done === 'loggedout') return '<div class="alert">Telegram is logged out: this connector no longer appears in Telegram → Settings → Devices.</div>';
    if (done === 'revoked') return '<div class="alert">Access revoked: that client must connect again.</div>';
    if (done === 'riskcleared') return '<div class="alert">Cleared: first messages to new people go out directly again, until Claude reads another risky message.</div>';
    if (done === 'forgotten') return '<div class="alert">Removed: a first message to that chat needs your approval again, unless your account has written there.</div>';
    if (done.startsWith('error:')) return `<div class="alert error">${esc(done.slice(6, 400))}</div>`;
    return '';
  }

  function telegramCard(s: LinkState): string {
    switch (s.state) {
      case 'needs_api_keys':
        return `<div class="card"><h2>Telegram <span class="badge warn">not set up</span></h2>
<p>Telegram asks every app that logs in to an account for its own API key, free and personal:</p>
<ol><li>Open <a href="https://my.telegram.org/apps" rel="noreferrer">my.telegram.org</a> and log in with your phone number (Telegram sends the code to your Telegram app).</li>
<li>Choose <strong>API development tools</strong> and fill in the short form: App title "Claude connector", Short name "claudeconnector", Platform "Other". Leave the rest empty.</li>
<li>Copy <strong>App api_id</strong> and <strong>App api_hash</strong> below.</li></ol>
<form method="post" action="/admin/keys"><label>api_id<br><input type="text" name="api_id" inputmode="numeric" required></label><label>api_hash<br><input type="text" name="api_hash" required autocomplete="off"></label><div class="row"><button class="primary" type="submit">Save</button></div></form>
<p class="muted">They are stored encrypted on this server. (Or set TELEGRAM_API_ID and TELEGRAM_API_HASH in the server's variables.)</p></div>`;
      case 'logged_out':
        return `<div class="card"><h2>Telegram <span class="badge warn">not logged in</span></h2>
<p>This connector logs in to your Telegram account like another Telegram app (it will show in Telegram → Settings → Devices). Telegram keeps your whole history, so Claude can read any chat back to its start.</p>
<form method="post" action="/admin/phone"><label>Your Telegram phone number, with country code<br><input type="tel" name="phone" placeholder="+33 6 12 34 56 78" required></label><div class="row"><button class="primary" type="submit">Send me a login code</button></div></form>
<p class="muted">Telegram sends the code inside your Telegram app (a message from "Telegram"), or by SMS.${d.tg.keysFromEnvironment() ? '' : ' Wrong API keys? Clear them by setting new ones in the server variables.'}</p></div>`;
      case 'awaiting_code':
        return `<div class="card"><h2>Enter the login code</h2>
<p>Telegram sent a code to ${s.viaApp ? 'your <strong>Telegram app</strong> (a message from "Telegram" in your chats)' : 'your phone by <strong>SMS</strong>'} for <strong>${esc(s.phone)}</strong>.</p>
<div class="alert warn">Never send this code to anyone in a chat: Telegram blocks a login whose code was shared in a message. Type it only here.</div>
<form method="post" action="/admin/code"><label>Code<br><input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus></label><div class="row"><button class="primary" type="submit">Log in</button></div></form>
<form method="post" action="/admin/cancel"><button type="submit">Cancel</button></form></div>`;
      case 'awaiting_password':
        return `<div class="card"><h2>Two-step verification</h2>
<p>Your account has a cloud password. Enter it to finish logging in${s.hint ? ` (hint: <em>${esc(s.hint)}</em>)` : ''}.</p>
<form method="post" action="/admin/password"><label>Cloud password<br><input type="password" name="password" autocomplete="current-password" required autofocus></label><div class="row"><button class="primary" type="submit">Log in</button></div></form>
<form method="post" action="/admin/cancel"><button type="submit">Cancel</button></form></div>`;
      case 'connecting':
        return '<div class="card"><h2>Telegram <span class="badge warn">connecting</span></h2><p>Connecting to Telegram…</p></div>';
      case 'error':
        return `<div class="card"><h2>Telegram <span class="badge warn">error</span></h2><p>${esc(s.message)}</p>${logoutForm()}</div>`;
      case 'open':
        return `<div class="card"><h2>Telegram <span class="badge">connected</span></h2>
<div>Account: <strong>${esc(s.me.name)}</strong>${s.me.username ? ` @${esc(s.me.username)}` : ''}${s.me.phone ? ` · ${esc(s.me.phone)}` : ''}, connected since ${esc(fmtTime(Math.floor(s.since / 1000)))}</div>
<p class="muted">This session appears in Telegram → Settings → Devices as "Claude connector"; ending it there also logs this connector out.</p>
${logoutForm()}</div>`;
    }
  }

  function logoutForm(): string {
    return `<form method="post" action="/admin/logout-telegram" class="row"><label><input type="checkbox" name="confirm" value="yes"> End the Telegram session</label><button class="danger" type="submit">Log out of Telegram</button></form>`;
  }

  function approvalsCard(): string {
    if (!d.config.newRecipientApproval) {
      return '<div class="card"><h2>First messages to new recipients</h2><p class="muted">Off: Claude sends to any chat without asking here. Set <code>NEW_RECIPIENT_APPROVAL=on</code> (or remove it) in the server variables to hold them for your approval after a risky message.</p></div>';
    }
    if (!d.approvals) return '';
    const tz = d.config.defaultTimezone;
    const pending = d.approvals.store.listPending();
    const approved = d.approvals.store.listApproved();
    const pendingRows = pending
      .map((a) => `<tr><td>${esc(a.summary.action)}</td><td>${esc(a.summary.recipient.name)}</td><td>${esc(localTime(a.createdAt, tz))}</td><td><a class="btn" href="/admin/approvals/${esc(a.id)}">Open</a></td></tr>`)
      .join('');
    const approvedRows = approved
      .map(
        (c) =>
          `<tr><td>${esc(c.name ?? c.chatId)}</td><td>${esc(localTime(c.approvedAt, tz))}</td><td><form method="post" action="/admin/recipients/remove" class="inline"><input type="hidden" name="chat" value="${esc(c.chatId)}"><button class="danger" type="submit">Remove</button></form></td></tr>`,
      )
      .join('');
    const riskEnds = d.approvals.recentRisk?.endsAt();
    const risk = riskEnds
      ? `<p><span class="badge warn">holding</span> Claude read a message that tried to give it instructions or asked for a code: first messages to new people wait for your tap until ${esc(localTime(riskEnds, tz))}.</p>
<form method="post" action="/admin/risk/clear" class="row"><button type="submit">Clear now</button></form>`
      : '<p class="muted">No risky message read in the last 30 minutes: first messages to new people go out directly.</p>';
    return `<div class="card"><h2>First messages to new recipients</h2><p>Sends to new people are only held for 30 minutes after Claude read a risky message (one that tried to give it instructions or asked for a code). Then, when Claude writes to a chat your account has never written in (a person, group or bot), nothing is sent: Claude gives you a link, and only your tap on Send there sends it.</p>
${risk}
${pending.length ? `<table><tr><th>Waiting</th><th>To</th><th>Asked</th><th></th></tr>${pendingRows}</table>` : '<p class="muted">Nothing is waiting for your approval.</p>'}
${approved.length ? `<h2>Approved recipients</h2><table><tr><th>Chat</th><th>Approved</th><th></th></tr>${approvedRows}</table>` : ''}
<p class="muted">Set <code>NEW_RECIPIENT_APPROVAL=off</code> in the server variables to turn this off.</p></div>`;
  }

  function botsCard(): string {
    const bots = d.config.botAllowlist;
    return `<div class="card"><h2>Bots Claude may talk to</h2>${
      bots.length ? `<p>${bots.map((b) => `<code>@${esc(b)}</code>`).join(', ')}</p>` : '<p class="muted">None. Claude can read any bot conversation, but sends messages and presses buttons only in bots listed here.</p>'
    }<p class="muted">Set <code>TELEGRAM_BOT_ALLOWLIST</code> (usernames, comma-separated) in the server variables to change the list. Each call still asks you first.</p></div>`;
  }

  function claudeCard(): string {
    const families = d.store.listTokenFamilies();
    const rows = families
      .map((f) => `<tr><td><code>${esc(f.clientId.slice(0, 48))}</code></td><td>${esc(fmtTime(f.createdAt))}</td><td><form method="post" action="/admin/revoke" class="inline"><input type="hidden" name="family" value="${esc(f.familyId)}"><button class="danger" type="submit">Revoke</button></form></td></tr>`)
      .join('');
    return `<div class="card"><h2>Claude</h2><p>In Claude: Settings → Connectors → <strong>Add custom connector</strong>, and paste <code>${esc(d.config.mcpUrl.href)}</code>. Claude then sends you here to approve it.</p>
<p class="muted">In the connector's tool permissions, set the sending tools (telegram_send_message, telegram_send_file, telegram_bot) to <strong>Ask</strong>, so nothing goes out without you seeing it.</p>
${families.length ? `<table><tr><th>Connected client</th><th>Since</th><th></th></tr>${rows}</table>` : '<p class="muted">No client connected yet.</p>'}</div>`;
  }

  function bridgeCard(): string {
    const hosts = d.config.peerUploadHosts;
    return `<div class="card"><h2>Files with your other connectors</h2>${
      hosts.length
        ? `<p>Telegram files may go to: ${hosts.map((h) => `<code>${esc(h)}</code>`).join(', ')}.</p>`
        : '<div class="alert warn">No connector may receive files yet: set <code>PEER_UPLOAD_HOSTS</code> to the host names of your G-Spot Assistant and WhatsApp connector.</div>'
    }<p class="muted">For files to come here from them, they list this server (<code>${esc(d.config.baseUrl.host)}</code>) in their own <code>PEER_UPLOAD_HOSTS</code>.</p></div>`;
  }

  function serverCard(): string {
    const m = memoryReport();
    const hours = Math.floor(process.uptime() / 3600);
    const up = hours >= 48 ? `${Math.floor(hours / 24)} days` : hours >= 1 ? `${hours} h` : `${Math.max(1, Math.round(process.uptime() / 60))} min`;
    return `<div class="card muted">Memory: ${m.rssMb} MB${m.containerMb !== undefined ? ` (container ${m.containerMb} MB)` : ''} · running for ${up}</div>`;
  }

  function storageBanner(): string {
    return d.config.storageWarning ? `<div class="alert error">${esc(d.config.storageWarning)}</div>` : '';
  }

  return r;
}
