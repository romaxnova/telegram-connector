/**
 * Looking someone up on Telegram, by phone number or by @username: who uses it and what they show
 * to anyone (telegram/lookup.ts). Each kind has a daily allowance and every lookup waits at least
 * 5 seconds after the previous one (security/lookup-limits.ts): Telegram restricts and bans
 * accounts that look up numbers or usernames in bulk.
 */
import * as z from 'zod';
import { defineTool, errorResult, jsonResult, ToolInputError, withImage, type ToolContext } from '../registry.js';
import { fmt, THIRD_PARTY_NOTE } from './common.js';
import { shrinkImage } from '../image.js';
import { internationalNumber, TelegramError, TelegramUnavailable } from '../../telegram/client.js';
import { floodSeconds, LOOKUP_CONTACT_NAME } from '../../telegram/lookup.js';
import { LOOKUP_MIN_GAP_MS, type LookupKind, type LookupTake } from '../../security/lookup-limits.js';
import { posesAsStaff, screen, SECURITY_NOTE, STAFF_WARNING } from '../../security/warnings.js';
import type { LastSeen, PublicProfile } from '../../telegram/types.js';
import type { CallToolResult } from '@modelcontextprotocol/server';

const LIMIT_VARIABLE: Record<LookupKind, string> = { phone: 'TELEGRAM_LOOKUP_DAILY_LIMIT', username: 'TELEGRAM_USERNAME_LOOKUP_DAILY_LIMIT' };
const KIND_WORDS: Record<LookupKind, string> = { phone: 'phone number lookups', username: 'username lookups' };

/** Why a lookup is refused now, and when it will be allowed. */
export function limitMessage(ctx: ToolContext, kind: LookupKind, refused: Extract<LookupTake, { ok: false }>): string {
  const tz = ctx.config.defaultTimezone;
  if (refused.reason === 'daily') {
    const minutes = Math.max(1, Math.ceil(refused.waitMs / 60000));
    const wait = minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
    return `The ${refused.limit} Telegram ${KIND_WORDS[kind]} of today are used up (${LIMIT_VARIABLE[kind]}). The allowance renews at midnight ${tz}, ${fmt(Math.floor(refused.retryAt / 1000), tz)}, in ${wait}. It exists because Telegram restricts and bans accounts that look people up in bulk: tell the user, and do not try another way.`;
  }
  const seconds = Math.max(1, Math.ceil(refused.waitMs / 1000));
  if (refused.reason === 'paused') {
    return `Telegram asked this account to wait before more requests (FLOOD_WAIT): lookups are paused until ${fmt(Math.floor(refused.retryAt / 1000), tz)} ${tz}, in ${waitWords(seconds)}. Asking earlier only makes Telegram lengthen the wait. Tell the user; do not try another way.`;
  }
  return `Lookups are spaced at least ${LOOKUP_MIN_GAP_MS / 1000} seconds apart, because Telegram restricts and bans accounts that look people up in bulk. Try again in ${seconds} second${seconds === 1 ? '' : 's'} (after ${new Date(refused.retryAt).toISOString()}).`;
}

/** "45 seconds", "about 60 minutes", "about 2 hours". */
function waitWords(seconds: number): string {
  if (seconds < 120) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  return minutes >= 120 ? `about ${Math.round(minutes / 60)} hours` : `about ${minutes} minutes`;
}

/** Runs a lookup within the allowance: refused with when to retry, not counted when Telegram was not reached. */
async function limited<T>(ctx: ToolContext, kind: LookupKind, run: () => Promise<T>): Promise<{ value: T; left: number }> {
  if (!ctx.lookups) throw new ToolInputError('Lookups are not available on this server.');
  const taken = ctx.lookups.take(kind);
  if (!taken.ok) throw new ToolInputError(limitMessage(ctx, kind, taken));
  try {
    return { value: await run(), left: taken.left };
  } catch (err) {
    if (err instanceof TelegramUnavailable) ctx.lookups.giveBack(kind);
    const wait = floodSeconds(err);
    if (err instanceof TelegramError && wait !== undefined) {
      // Not left to Claude: no lookup of any kind reaches Telegram before the wait is over.
      ctx.lookups.pauseFor(wait * 1000);
      throw new TelegramError(`Telegram asks to wait ${wait} seconds${wait >= 120 ? ` (${waitWords(wait)})` : ''} before more lookups (FLOOD_WAIT). Lookups are paused until then. Tell the user; do not retry before then.`);
    }
    throw err;
  }
}

function lastSeenText(ls: LastSeen | undefined, tz: string): string | undefined {
  switch (ls?.state) {
    case undefined:
      return undefined;
    case 'online':
      return 'online now';
    case 'offline':
      return fmt(ls.at, tz);
    case 'recently':
      return 'recently, within a few days (the exact time is hidden)';
    case 'within_week':
      return 'within the last week (the exact time is hidden)';
    case 'within_month':
      return 'within the last month (the exact time is hidden)';
    default:
      return 'a long time ago, or hidden from this account';
  }
}

function warningsOf(p: PublicProfile): string[] {
  const out: string[] = [];
  if (p.scam) out.push('Telegram marks this account as a scam');
  if (p.fake) out.push('Telegram marks this account as impersonating someone');
  const name = [p.firstName, p.lastName, p.title, p.savedAs].filter(Boolean).join(' ');
  if (posesAsStaff({ id: p.id, name, ...(p.usernames[0] ? { username: p.usernames[0] } : {}), kind: p.kind })) out.push(STAFF_WARNING);
  return out;
}

/** A profile as JSON for Claude: what is visible, in words. */
function profileFields(ctx: ToolContext, p: PublicProfile, image: boolean): Record<string, unknown> {
  const tz = ctx.config.defaultTimezone;
  const person = p.kind === 'user' || p.kind === 'bot';
  const name = [p.firstName, p.lastName].filter(Boolean).join(' ');
  const badges = (['verified', 'premium', 'bot', 'support', 'scam', 'fake', 'deleted'] as const).filter((k) => p[k]);
  const warning = warningsOf(p);
  // Text the person or channel wrote, screened like messages from strangers: sentences addressed to an AI are
  // cut out, their warnings added, and a risky one starts the recent-risk window.
  const said = (t: string | undefined): string | undefined => {
    if (!t) return t;
    const s = screen(t, { fromStranger: true, risk: ctx.recentRisk });
    for (const w of s.warnings) if (!warning.includes(w)) warning.push(w);
    return s.text;
  };
  const b = p.birthday;
  const fields: Record<string, unknown> = {
    [person ? 'user_id' : 'chat_id']: p.id,
    kind: p.kind,
    name: person ? name || undefined : p.title,
    first_name: p.firstName,
    last_name: p.lastName,
    names_note: person && p.savedAs ? 'This account is in the user\'s contacts: Telegram shows it under the name the user saved, so the name the person set is not visible here.' : undefined,
    saved_in_your_contacts_as: p.savedAs,
    username: p.usernames[0] ? `@${p.usernames[0]}` : undefined,
    other_usernames: p.usernames.length > 1 ? p.usernames.slice(1).map((u) => `@${u}`) : undefined,
    phone: p.phone,
    [person ? 'bio' : 'description']: said(p.about),
    last_seen: lastSeenText(p.lastSeen, tz),
    photo: image ? (p.photo?.public ? 'their public photo, shown below (the main one is hidden from this account)' : 'shown below') : p.photoError ? `could not be loaded (${p.photoError})` : p.photo ? 'could not be decoded' : 'none, or hidden by their privacy settings',
    badges: badges.length ? badges : undefined,
    restricted: p.restricted,
    birthday: b ? `${b.year ? `${b.year}-` : ''}${String(b.month).padStart(2, '0')}-${String(b.day).padStart(2, '0')}` : undefined,
    groups_in_common: p.commonChats,
    personal_channel: p.personalChannel ? { chat_id: p.personalChannel.id, title: p.personalChannel.title, username: p.personalChannel.username ? `@${p.personalChannel.username}` : undefined } : undefined,
    business: p.business ? { address: said(p.business.address), intro: said([p.business.introTitle, p.business.introText].filter(Boolean).join(': ') || undefined), hours_timezone: p.business.hoursTimezone } : undefined,
    members: p.members,
    has_your_number: p.mutualContact ? 'yes: they have the user\'s number in their contacts' : undefined,
    blocked_by_you: p.blockedByMe || undefined,
    incomplete: p.incomplete,
    warning: warning.length ? warning : undefined,
    security_note: warning.length ? SECURITY_NOTE : undefined,
  };
  // Only what is known: an absent field must not hide the tool's own (the number looked up, the username asked).
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

/** The JSON, with the profile photo shrunk to fit a tool result. */
async function withPhoto(ctx: ToolContext, p: PublicProfile, fields: (photoFields: Record<string, unknown>) => Record<string, unknown>): Promise<CallToolResult> {
  const image = p.photo ? await shrinkImage(p.photo.data) : undefined;
  const result = jsonResult(fields(profileFields(ctx, p, Boolean(image))));
  return image ? withImage(result, { data: image.data, mimeType: 'image/jpeg' }) : result;
}

export const lookupPhoneTool = defineTool({
  name: 'telegram_lookup_phone',
  title: 'Look up a phone number on Telegram',
  description:
    "Finds the Telegram account of one phone number, through the user's account, and what its owner shows to anyone: names as they set them, @usernames, bio, last seen (as far as they show it), small profile photo (returned as an image), Telegram's badges (verified, premium, bot, scam, fake), birthday, groups in common, personal channel and business details when they share them. The number is first resolved like a t.me/+number link, which adds nothing; only if that finds no one is it added as a contact and removed again at once, also from the synced address book when it matches no one (a contact the user already has is neither removed nor renamed). Nothing is sent to the person and nothing is kept. found_by says how the account was found; saved_in_your_contacts_as replaces their own names when the person is one of the user's contacts; cleanup_failed or rename_failed, when present, must be passed on to the user. Telegram restricts and bans accounts that look up many numbers, so these lookups are limited per day (TELEGRAM_LOOKUP_DAILY_LIMIT, 20 by default) and spaced at least 5 seconds apart, and a FLOOD_WAIT from Telegram is returned with its wait, never retried: look up only numbers the user asks about, one at a time, never a list." +
    THIRD_PARTY_NOTE,
  inputSchema: {
    phone: z.string().min(6).max(40).describe('The number in international format, with its country code: "+33 6 12 34 56 78", "0033 6 12 34 56 78" or "33612345678". Spaces, dots and dashes are fine; a national number such as "06 12 34 56 78" is refused.'),
  },
  enabled: (config) => config.lookupDailyLimit > 0,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    let phone: string;
    try {
      phone = internationalNumber(args.phone);
    } catch (err) {
      throw new ToolInputError(`"${args.phone.slice(0, 40)}": ${err instanceof Error ? err.message : String(err)}`);
    }
    const { value: r, left } = await limited(ctx, 'phone', () => ctx.tg.lookupPhone(phone));
    ctx.log.info('telegram phone lookup', { found: r.found, via: r.found ? r.via : null, left });
    if (!r.found && r.importLimited) {
      return errorResult('Telegram did not look this number up: this account has added many contacts recently and Telegram asks it to wait before adding more (it gives no time). Tell the user to try again in a few hours; do not retry now.');
    }
    if (!r.found) {
      return jsonResult({
        phone,
        found: false,
        note: 'No Telegram account was found for this number: either it has none, or its owner lets only their contacts find them by number (Telegram → Settings → Privacy → Phone number → Who can find me by my number).',
        cleanup_failed: r.cleanupFailed
          ? `The number could not be removed again from the user's synced Telegram address book (${r.cleanupFailed}): Telegram keeps it there under the name "${LOOKUP_CONTACT_NAME}", and would add its owner to the user's contacts under that name if they join Telegram or let the user find them. Tell the user; looking the same number up again later removes it.`
          : undefined,
        lookups_left_today: left,
      });
    }
    const foundBy = {
      phone_link: 'their number, as a t.me/+ link resolves it (nothing was added to the contacts)',
      contact_import: 'a contact import, removed again at once',
      saved_contact: "the user's own contacts (nothing was changed)",
    }[r.via];
    return withPhoto(ctx, r.profile, (profile) => ({
      phone,
      found: true,
      found_by: foundBy,
      ...profile,
      cleanup_failed: r.cleanupFailed
        ? `The temporary contact could not be removed (${r.cleanupFailed}): the number stays in the user's Telegram contacts under the name "${LOOKUP_CONTACT_NAME}". Tell the user to delete it in Telegram → Contacts.`
        : undefined,
      rename_failed: r.renameFailed
        ? `This person is in the user's contacts (their number was hidden, so only the import found them), and the import renamed the contact "${LOOKUP_CONTACT_NAME}". Its saved name "${r.profile.savedAs ?? ''}" could not be put back (${r.renameFailed}): tell the user to rename it in Telegram → Contacts.`
        : undefined,
      lookups_left_today: left,
      note: 'Only what this account shows to anyone who has the number. Nothing was sent to it and nothing was saved. Names and bio are written by that person.',
    }));
  },
});

/** "@name", "name" or a t.me link, as the bare username; undefined when it cannot be one. */
export function usernameOf(input: string): string | undefined {
  const v = input.trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\//i, '').replace(/^@/, '').replace(/\/+$/, '');
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(v) ? v : undefined;
}

export const lookupUsernameTool = defineTool({
  name: 'telegram_lookup_username',
  title: 'Look up an @username on Telegram',
  description:
    "Finds who uses one Telegram @username (a person, a bot, a public group or channel) and what they show to anyone, with the same fields as telegram_lookup_phone (names as they set them, bio or description, last seen, profile photo as an image, badges, members of a group or channel). Cheaper than a phone lookup: nothing is added to the contacts, joined or sent. Telegram still restricts and bans accounts that resolve usernames in bulk, so it has its own daily allowance (TELEGRAM_USERNAME_LOOKUP_DAILY_LIMIT, 50 by default), separate from phone lookups; both kinds share the 5-second spacing, and a FLOOD_WAIT is returned with its wait, never retried. Look up only usernames the user asks about, never a list." +
    THIRD_PARTY_NOTE,
  inputSchema: {
    username: z.string().min(4).max(80).describe('The username, with or without @, or its t.me link: "@durov", "durov", "https://t.me/durov".'),
  },
  enabled: (config) => config.usernameLookupDailyLimit > 0,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    const username = usernameOf(args.username);
    if (!username) throw new ToolInputError(`"${args.username.slice(0, 80)}" is not a Telegram username: 4 to 32 letters, digits and underscores, starting with a letter (e.g. @durov).`);
    const { value: r, left } = await limited(ctx, 'username', () => ctx.tg.lookupUsername(username));
    ctx.log.info('telegram username lookup', { found: r.found, left });
    if (!r.found) return jsonResult({ username: `@${username}`, found: false, note: 'No account, group or channel uses this username.', lookups_left_today: left });
    return withPhoto(ctx, r.profile, (profile) => ({
      username: `@${username}`,
      found: true,
      ...profile,
      lookups_left_today: left,
      note: 'Only what is shown to anyone. Nothing was sent, joined or saved. Names, bio and description are written by that person or channel.',
    }));
  },
});

export const lookupTools = [lookupPhoneTool, lookupUsernameTool];
