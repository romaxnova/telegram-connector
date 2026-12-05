/**
 * Looking someone up on Telegram by phone number or @username, through the owner's account: who
 * uses it, and what they show to anyone (names as they set them, usernames, bio, last seen, profile
 * photo, Telegram's badges), as far as their privacy settings allow.
 *
 * A phone number is first resolved the way a t.me/+number link is (contacts.resolvePhone), which
 * changes nothing. Only when that finds no one is the number added as a contact
 * (contacts.importContacts, under a neutral name) and removed at once (contacts.deleteContacts, in a
 * finally), the way Telegram apps find people from the address book. Telegram keeps every imported
 * number in the account's synced address book, also one that matched no one (to say when its owner
 * joins or lets themselves be found): such a number is removed again by phone
 * (contacts.deleteByPhones). A number already in the owner's contacts is never imported: that would
 * rename the saved contact, and the removal would delete it. When the number of a contact is hidden
 * (the check cannot see it) and the import finds that contact, its saved name is put back and it is
 * kept. Nothing about the person is stored.
 *
 * Telegram's FLOOD_WAIT is not waited out here: the request fails with the wait, so a lookup never
 * repeats by itself (the removal of the temporary contact excepted).
 */
import { randomBytes } from 'node:crypto';
import { Api } from 'telegram';
import bigInt from 'big-integer';
import type { ChatKind, LastSeen, PhoneLookup, PublicProfile, UsernameLookup } from './types.js';

/** What a lookup needs from the client. invoke must not wait out FLOOD_WAIT by itself. */
export interface LookupApi {
  invoke<R extends Api.AnyRequest>(request: R): Promise<R['__response']>;
  downloadProfilePhoto(entity: Api.User | Api.Channel | Api.Chat, params: { isBig: boolean }): Promise<string | Buffer | undefined>;
  downloadMedia(media: Api.TypeMessageMedia, params: { thumb?: Api.TypePhotoSize }): Promise<string | Buffer | undefined>;
  /** Waits before the second try at removing the temporary contact (replaceable in tests). */
  sleep?(ms: number): Promise<void>;
}

/** The first name the number is imported under, for the moment it is a contact. */
export const LOOKUP_CONTACT_NAME = 'Lookup';

/** Seconds of a FLOOD_WAIT, if the error is one (GramJS's, or the client's explanation of it). */
export function floodSeconds(err: unknown): number | undefined {
  const s = (err as { seconds?: unknown })?.seconds;
  if (typeof s === 'number' && Number.isFinite(s)) return s;
  const text = `${(err as { errorMessage?: string })?.errorMessage ?? ''} ${err instanceof Error ? err.message : String(err)}`;
  const m = /FLOOD_WAIT_(\d+)|A wait of (\d+) seconds|asks to wait (\d+) seconds/.exec(text);
  return m ? Number(m[1] ?? m[2] ?? m[3]) : undefined;
}

function rpcCode(err: unknown): string {
  return (err as { errorMessage?: string })?.errorMessage ?? (err instanceof Error ? err.message : String(err));
}

/** An error in a few words; a FLOOD_WAIT with its wait (GramJS's errorMessage says only "FLOOD"). */
function short(err: unknown): string {
  const wait = floodSeconds(err);
  return wait !== undefined ? `FLOOD_WAIT: Telegram asks to wait ${wait} seconds` : rpcCode(err).slice(0, 160);
}

function lastSeen(status: Api.TypeUserStatus | undefined): LastSeen {
  if (status instanceof Api.UserStatusOnline) return { state: 'online' };
  if (status instanceof Api.UserStatusOffline) return { state: 'offline', at: status.wasOnline };
  if (status instanceof Api.UserStatusRecently) return { state: 'recently' };
  if (status instanceof Api.UserStatusLastWeek) return { state: 'within_week' };
  if (status instanceof Api.UserStatusLastMonth) return { state: 'within_month' };
  return { state: 'long_ago_or_hidden' };
}

function usernamesOf(e: { username?: string; usernames?: Api.TypeUsername[] }): string[] {
  const list = (e.usernames ?? []).filter((u) => u.active).map((u) => u.username);
  if (e.username && !list.includes(e.username)) list.unshift(e.username);
  return list;
}

function inputUser(u: Api.User): Api.InputUser {
  return new Api.InputUser({ userId: u.id, accessHash: u.accessHash ?? bigInt.zero });
}

function sameId(a: { toString(): string } | undefined, b: { toString(): string } | undefined): boolean {
  return a !== undefined && b !== undefined && a.toString() === b.toString();
}

function userIn(users: Api.TypeUser[] | undefined, id: { toString(): string }): Api.User | undefined {
  return users?.find((u): u is Api.User => u instanceof Api.User && sameId(u.id, id));
}

/** A user's public fields. `names`: false when the names on this object are a contact name the user saved. */
function userProfile(u: Api.User, names: boolean): PublicProfile {
  return {
    id: u.id.toString(),
    kind: u.bot ? 'bot' : 'user',
    ...(names ? { firstName: u.firstName || undefined, lastName: u.lastName || undefined } : {}),
    usernames: usernamesOf(u),
    phone: u.phone ? `+${u.phone}` : undefined,
    bot: u.bot || undefined,
    premium: u.premium || undefined,
    verified: u.verified || undefined,
    scam: u.scam || undefined,
    fake: u.fake || undefined,
    deleted: u.deleted || undefined,
    support: u.support || undefined,
    restricted: u.restricted && u.restrictionReason?.length ? u.restrictionReason.map((r) => r.text) : undefined,
    lastSeen: u.bot ? undefined : lastSeen(u.status),
    mutualContact: u.mutualContact || undefined,
  };
}

/** Takes the names, usernames, last seen and phone from a fresher user object. */
function refresh(profile: PublicProfile, u: Api.User): void {
  Object.assign(profile, { firstName: u.firstName || undefined, lastName: u.lastName || undefined, usernames: usernamesOf(u), lastSeen: u.bot ? undefined : lastSeen(u.status), phone: u.phone ? `+${u.phone}` : profile.phone });
}

/** The bio and the other details of users.getFullUser; the fresh user object comes with it. */
async function withFullUser(api: LookupApi, u: Api.User, profile: PublicProfile): Promise<{ user?: Api.User; full?: Api.UserFull }> {
  try {
    const res = await api.invoke(new Api.users.GetFullUser({ id: inputUser(u) }));
    const f = res.fullUser;
    if (!(f instanceof Api.UserFull)) return {};
    profile.about = f.about || undefined;
    profile.commonChats = f.commonChatsCount || undefined;
    profile.blockedByMe = f.blocked || undefined;
    if (f.birthday instanceof Api.Birthday) profile.birthday = { day: f.birthday.day, month: f.birthday.month, ...(f.birthday.year ? { year: f.birthday.year } : {}) };
    if (f.personalChannelId) {
      const ch = res.chats.find((c): c is Api.Channel => c instanceof Api.Channel && sameId(c.id, f.personalChannelId));
      if (ch) profile.personalChannel = { id: `-100${ch.id.toString()}`, title: ch.title, ...(ch.username ? { username: ch.username } : {}) };
    }
    const business = {
      address: f.businessLocation instanceof Api.BusinessLocation ? f.businessLocation.address || undefined : undefined,
      introTitle: f.businessIntro instanceof Api.BusinessIntro ? f.businessIntro.title || undefined : undefined,
      introText: f.businessIntro instanceof Api.BusinessIntro ? f.businessIntro.description || undefined : undefined,
      hoursTimezone: f.businessWorkHours instanceof Api.BusinessWorkHours ? f.businessWorkHours.timezoneId || undefined : undefined,
    };
    if (Object.values(business).some(Boolean)) profile.business = business;
    return { user: userIn(res.users, u.id), full: f };
  } catch (err) {
    const wait = floodSeconds(err);
    profile.incomplete = wait !== undefined ? `Telegram asks to wait ${wait} seconds before more requests: the bio and other details were not read.` : `The bio and other details could not be read (${short(err)}).`;
    return {};
  }
}

/** The small profile photo, or the public one shown to people who cannot see the main photo. */
async function photoOf(api: LookupApi, entity: Api.User | Api.Channel | Api.Chat, full: Api.UserFull | undefined, profile: PublicProfile): Promise<void> {
  try {
    // A photo the user set for one of their contacts (personal) is theirs, not the person's.
    const personal = entity.photo instanceof Api.UserProfilePhoto && Boolean(entity.photo.personal);
    const main = (entity.photo instanceof Api.UserProfilePhoto || entity.photo instanceof Api.ChatPhoto) && !personal;
    if (main) {
      const data = await api.downloadProfilePhoto(entity, { isBig: false });
      if (Buffer.isBuffer(data) && data.length) profile.photo = { data, mimeType: 'image/jpeg' };
      return;
    }
    const own = personal && full?.profilePhoto instanceof Api.Photo ? full.profilePhoto : undefined;
    const photo = own ?? (full?.fallbackPhoto instanceof Api.Photo ? full.fallbackPhoto : undefined);
    if (photo) {
      // Profile photos come in 160 (a), 320 (b) and 640 (c) pixel squares: the small one, as for the main photo.
      const sizes = photo.sizes.filter((p) => p instanceof Api.PhotoSize || p instanceof Api.PhotoSizeProgressive);
      const thumb = sizes.find((p) => p.type === 'a') ?? sizes[0];
      if (!thumb) return;
      const data = await api.downloadMedia(new Api.MessageMediaPhoto({ photo }), { thumb });
      if (Buffer.isBuffer(data) && data.length) profile.photo = { data, mimeType: 'image/jpeg', ...(own ? {} : { public: true }) };
    }
  } catch (err) {
    const wait = floodSeconds(err);
    profile.photoError = wait !== undefined ? `Telegram asks to wait ${wait} seconds` : short(err);
  }
}

/** Whether the names on a user object are the neutral contact name given at import, not theirs. */
function importName(u: Api.User): boolean {
  return Boolean(u.contact) || (u.firstName === LOOKUP_CONTACT_NAME && !u.lastName);
}

/**
 * Undoes what the import changed in the user's contacts; a second try after a short FLOOD_WAIT.
 * Returns the users of Telegram's answer, or why it failed.
 */
async function undo(api: LookupApi, request: Api.AnyRequest): Promise<{ users: Api.TypeUser[]; error?: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await api.invoke(request);
      return { users: (res as { users?: Api.TypeUser[] }).users ?? [] };
    } catch (err) {
      const wait = floodSeconds(err);
      if (attempt >= 2 || (wait !== undefined && wait > 60)) return { users: [], error: short(err) };
      await (api.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(Math.max(1, wait ?? 1) * 1000);
    }
  }
}

/** The name a contact is saved under, as the user wrote it. */
function savedName(u: Api.User): string | undefined {
  return [u.firstName, u.lastName].filter(Boolean).join(' ') || undefined;
}

/** Looks up a phone number: digits with country code, "+" optional. */
export async function lookupPhone(api: LookupApi, phone: string): Promise<PhoneLookup> {
  const digits = phone.replace(/\D/g, '');

  // 1. As a t.me/+number link would: no contact is added.
  let resolved: Api.User | undefined;
  try {
    const r = await api.invoke(new Api.contacts.ResolvePhone({ phone: digits }));
    if (r.peer instanceof Api.PeerUser) resolved = userIn(r.users, r.peer.userId);
  } catch (err) {
    if (!/PHONE_NOT_OCCUPIED/.test(rpcCode(err))) throw err;
  }

  // 2. A number in the user's contacts is never imported (it would be renamed, then deleted).
  let saved: Api.User | undefined = resolved?.contact ? resolved : undefined;
  /** The user's contacts by id, with the names they are saved under. */
  const contactsBefore = new Map<string, Api.User>();
  if (!resolved) {
    const contacts = await api.invoke(new Api.contacts.GetContacts({ hash: bigInt.zero }));
    if (contacts instanceof Api.contacts.Contacts) {
      for (const u of contacts.users) if (u instanceof Api.User) contactsBefore.set(u.id.toString(), u);
      saved = [...contactsBefore.values()].find((u) => u.phone?.replace(/\D/g, '') === digits);
    }
  }
  if (saved) {
    const profile = userProfile(saved, false);
    profile.savedAs = savedName(saved);
    const { full } = await withFullUser(api, saved, profile);
    await photoOf(api, saved, full, profile);
    return { found: true, profile, via: 'saved_contact' };
  }
  if (resolved) {
    const profile = userProfile(resolved, true);
    const { user, full } = await withFullUser(api, resolved, profile);
    if (user && !user.contact) refresh(profile, user);
    await photoOf(api, user ?? resolved, full, profile);
    return { found: true, profile, via: 'phone_link' };
  }

  // 3. As Telegram apps find people from the address book: added as a contact, removed at once.
  const clientId = bigInt(randomBytes(6).toString('hex'), 16);
  let imported: Api.User | undefined;
  /** Set once Telegram took the number into the address book (it answered, and not with retry_contacts). */
  let kept = false;
  let removal: { users: Api.TypeUser[]; error?: string } | undefined;
  let mutualContact: boolean | undefined;
  /** A contact of the user's whose number was hidden from the check above, found by the import. */
  let existing: Api.User | undefined;
  try {
    let res: Api.contacts.ImportedContacts;
    try {
      res = await api.invoke(new Api.contacts.ImportContacts({ contacts: [new Api.InputPhoneContact({ clientId, phone: digits, firstName: LOOKUP_CONTACT_NAME, lastName: '' })] }));
    } catch (err) {
      // Telegram answered with an error: nothing was added. Any other failure (connection lost) may
      // have left the contact on Telegram's side: it is removed by number, as it cannot be one of the
      // user's own (checked above).
      if (!(err as { errorMessage?: string })?.errorMessage) await api.invoke(new Api.contacts.DeleteByPhones({ phones: [digits] })).catch(() => undefined);
      throw err;
    }
    if (res.retryContacts.some((id) => sameId(id, clientId))) return { found: false, importLimited: true };
    kept = true;
    const entry = res.imported.find((i) => sameId(i.clientId, clientId));
    imported = entry ? userIn(res.users, entry.userId) : undefined;
    existing = imported ? contactsBefore.get(imported.id.toString()) : undefined;
    // Said by Telegram for contacts only: whether they have the user's number too.
    mutualContact = imported?.mutualContact || undefined;
  } finally {
    if (existing && imported) {
      // Already a contact: the import renamed it. Its saved name is put back, and it stays.
      removal = await undo(api, new Api.contacts.AddContact({ id: inputUser(imported), firstName: existing.firstName ?? '', lastName: existing.lastName ?? '', phone: '' }));
    } else if (imported) {
      removal = await undo(api, new Api.contacts.DeleteContacts({ id: [inputUser(imported)] }));
    } else if (kept) {
      // No one found, but Telegram keeps the number in the address book: removed by number. An entry
      // the owner's phone had synced for the same number (no account, or hidden) had just been
      // renamed by the import; it goes too, rather than staying as "Lookup".
      removal = await undo(api, new Api.contacts.DeleteByPhones({ phones: [digits] }));
    }
  }
  if (!imported) return { found: false, ...(removal?.error ? { cleanupFailed: removal.error } : {}) };
  if (existing) {
    const profile = userProfile(existing, false);
    profile.savedAs = savedName(existing);
    const { full } = await withFullUser(api, imported, profile);
    await photoOf(api, existing, full, profile);
    return { found: true, profile, via: 'saved_contact', ...(removal?.error ? { renameFailed: removal.error } : {}) };
  }

  // The import makes Telegram show the neutral contact name: the names come from the user as fetched
  // after the removal (getFullUser, else the users of the deleteContacts update), never from the import.
  const profile = userProfile(imported, false);
  const { user, full } = await withFullUser(api, imported, profile);
  const fresh = [user, userIn(removal?.users, imported.id)].find((u): u is Api.User => Boolean(u) && !importName(u!));
  if (fresh) refresh(profile, fresh);
  profile.mutualContact = mutualContact;
  await photoOf(api, user ?? imported, full, profile);
  return { found: true, profile, via: 'contact_import', ...(removal?.error ? { cleanupFailed: removal.error } : {}) };
}

function chatKind(c: Api.Channel | Api.Chat): ChatKind {
  return c instanceof Api.Channel && !c.megagroup && !c.gigagroup ? 'channel' : 'group';
}

/** Looks up an @username (without @): a person, a bot, or a public group or channel. Nothing is joined or added. */
export async function lookupUsername(api: LookupApi, username: string): Promise<UsernameLookup> {
  let r: Api.contacts.ResolvedPeer;
  try {
    r = await api.invoke(new Api.contacts.ResolveUsername({ username }));
  } catch (err) {
    if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID/.test(rpcCode(err))) return { found: false };
    throw err;
  }
  if (r.peer instanceof Api.PeerUser) {
    const u = userIn(r.users, r.peer.userId);
    if (!u) return { found: false };
    // A saved contact shows the name the user saved: kept apart from theirs.
    const profile = userProfile(u, !u.contact);
    if (u.contact) profile.savedAs = [u.firstName, u.lastName].filter(Boolean).join(' ') || undefined;
    const { full } = await withFullUser(api, u, profile);
    await photoOf(api, u, full, profile);
    return { found: true, profile };
  }
  const id = r.peer instanceof Api.PeerChannel ? r.peer.channelId : r.peer instanceof Api.PeerChat ? r.peer.chatId : undefined;
  const chat = id === undefined ? undefined : r.chats.find((c): c is Api.Channel | Api.Chat => (c instanceof Api.Channel || c instanceof Api.Chat) && sameId(c.id, id));
  if (!chat) return { found: false };
  const profile: PublicProfile = {
    id: chat instanceof Api.Channel ? `-100${chat.id.toString()}` : `-${chat.id.toString()}`,
    kind: chatKind(chat),
    title: chat.title,
    usernames: chat instanceof Api.Channel ? usernamesOf(chat) : [],
    members: chat.participantsCount ?? undefined,
    ...(chat instanceof Api.Channel ? { verified: chat.verified || undefined, scam: chat.scam || undefined, fake: chat.fake || undefined } : {}),
  };
  if (chat instanceof Api.Channel) {
    try {
      const full = await api.invoke(new Api.channels.GetFullChannel({ channel: new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash ?? bigInt.zero }) }));
      if (full.fullChat instanceof Api.ChannelFull) {
        profile.about = full.fullChat.about || undefined;
        profile.members = full.fullChat.participantsCount ?? profile.members;
      }
    } catch (err) {
      const wait = floodSeconds(err);
      profile.incomplete = wait !== undefined ? `Telegram asks to wait ${wait} seconds before more requests: the description was not read.` : `The description could not be read (${short(err)}).`;
    }
  }
  await photoOf(api, chat, undefined, profile);
  return { found: true, profile };
}
