import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api, errors } from 'telegram';
import bigInt from 'big-integer';
import { floodSeconds, LOOKUP_CONTACT_NAME, lookupPhone, lookupUsername, type LookupApi } from './lookup.js';

const ID = bigInt(777000123);
const PHONE = '33612345678';
const PHOTO = Buffer.from('small-photo');
const PUBLIC_PHOTO = Buffer.from('public-photo');

/** A Telegram user as the API returns it: the names they set, unless `contact` (then the name the owner saved). */
function user(o: Partial<ConstructorParameters<typeof Api.User>[0]> = {}): Api.User {
  return new Api.User({
    id: ID,
    accessHash: bigInt(42),
    firstName: 'Camille',
    lastName: 'Martin',
    username: 'camille_m',
    status: new Api.UserStatusRecently({}),
    photo: new Api.UserProfilePhoto({ photoId: bigInt(9), dcId: 4 }),
    premium: true,
    ...o,
  });
}

function fullUser(o: Record<string, unknown> = {}, users: Api.TypeUser[] = [user()]): Api.users.UserFull {
  const f = new Api.UserFull({
    id: ID,
    about: 'Architecte · Paris',
    commonChatsCount: 2,
    settings: new Api.PeerSettings({}),
    notifySettings: new Api.PeerNotifySettings({}),
    birthday: new Api.Birthday({ day: 14, month: 7 }),
    ...o,
  } as ConstructorParameters<typeof Api.UserFull>[0]);
  return new Api.users.UserFull({ fullUser: f, chats: [], users });
}

function rpc(code: string): Error {
  return new errors.RPCError(code, undefined as never, 400);
}

function flood(seconds: number, request: Api.AnyRequest): Error {
  return new errors.FloodWaitError({ request, capture: seconds });
}

type Handler = (req: any, nth: number) => unknown;

/**
 * The client as a lookup sees it, answering each request from a script and recording it. A request
 * the script does not expect fails: a lookup that sent a message or joined a chat would fail here.
 */
function fakeApi(script: Record<string, Handler>) {
  const calls: string[] = [];
  const seen = new Map<string, number>();
  const requests: Api.AnyRequest[] = [];
  const api: LookupApi = {
    async invoke(req) {
      calls.push(req.className);
      requests.push(req);
      const nth = (seen.get(req.className) ?? 0) + 1;
      seen.set(req.className, nth);
      const h = script[req.className];
      if (!h) throw new Error(`unexpected request ${req.className}`);
      return (await h(req, nth)) as never;
    },
    async downloadProfilePhoto(_entity, { isBig }) {
      calls.push(`downloadProfilePhoto ${isBig ? 'big' : 'small'}`);
      return PHOTO;
    },
    async downloadMedia(_media, { thumb }) {
      calls.push(`downloadMedia ${(thumb as Api.PhotoSize).type}`);
      return PUBLIC_PHOTO;
    },
    async sleep(ms) {
      calls.push(`sleep ${ms}`);
    },
  };
  return { api, calls, requests };
}

const notOccupied: Handler = () => {
  throw rpc('PHONE_NOT_OCCUPIED');
};
const noContacts: Handler = () => new Api.contacts.Contacts({ contacts: [], savedCount: 0, users: [user({ id: bigInt(5), phone: '33699999999', contact: true })] });

/** An import that finds the person: Telegram shows them under the neutral name while they are a contact. */
const importFinds: Handler = (req: Api.contacts.ImportContacts) => {
  const c = req.contacts[0] as Api.InputPhoneContact;
  return new Api.contacts.ImportedContacts({
    imported: [new Api.ImportedContact({ userId: ID, clientId: c.clientId })],
    popularInvites: [],
    retryContacts: [],
    users: [user({ contact: true, mutualContact: true, firstName: LOOKUP_CONTACT_NAME, lastName: undefined, phone: PHONE })],
  });
};
const deleted: Handler = () => new Api.Updates({ updates: [], users: [user({ firstName: 'Camille', lastName: 'M.' })], chats: [], date: 0, seq: 0 });

test('lookup by phone: a number found like a t.me/+number link adds nothing to the contacts', async () => {
  const { api, calls } = fakeApi({
    'contacts.ResolvePhone': (req: Api.contacts.ResolvePhone) => {
      assert.equal(req.phone, PHONE);
      return new Api.contacts.ResolvedPeer({ peer: new Api.PeerUser({ userId: ID }), chats: [], users: [user({ phone: PHONE })] });
    },
    'users.GetFullUser': () => fullUser(),
  });
  const r = await lookupPhone(api, '+33612345678');
  assert.ok(r.found);
  assert.equal(r.via, 'phone_link');
  assert.equal(r.cleanupFailed, undefined);
  assert.deepEqual({ ...r.profile, photo: r.profile.photo?.data.toString() }, {
    id: '777000123',
    kind: 'user',
    firstName: 'Camille',
    lastName: 'Martin',
    usernames: ['camille_m'],
    phone: '+33612345678',
    bot: undefined,
    premium: true,
    verified: undefined,
    scam: undefined,
    fake: undefined,
    deleted: undefined,
    support: undefined,
    restricted: undefined,
    lastSeen: { state: 'recently' },
    mutualContact: undefined,
    about: 'Architecte · Paris',
    commonChats: 2,
    blockedByMe: undefined,
    birthday: { day: 14, month: 7 },
    photo: 'small-photo',
  });
  assert.deepEqual(calls, ['contacts.ResolvePhone', 'users.GetFullUser', 'downloadProfilePhoto small']);
});

test('lookup by phone: a number in the user\'s contacts is never imported, and its saved name is kept apart', async () => {
  const saved = user({ contact: true, firstName: 'Camille (dentiste)', lastName: undefined, phone: PHONE });
  const { api, calls } = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': () => new Api.contacts.Contacts({ contacts: [], savedCount: 0, users: [saved] }),
    'users.GetFullUser': () => fullUser({}, [saved]),
  });
  const r = await lookupPhone(api, PHONE);
  assert.ok(r.found);
  assert.equal(r.via, 'saved_contact');
  assert.equal(r.profile.savedAs, 'Camille (dentiste)');
  assert.equal(r.profile.firstName, undefined, 'the saved name is not passed off as theirs');
  assert.equal(r.profile.about, 'Architecte · Paris');
  assert.deepEqual(calls, ['contacts.ResolvePhone', 'contacts.GetContacts', 'users.GetFullUser', 'downloadProfilePhoto small']);

  // Found by the link but saved: the same, without even reading the contacts.
  const linked = fakeApi({
    'contacts.ResolvePhone': () => new Api.contacts.ResolvedPeer({ peer: new Api.PeerUser({ userId: ID }), chats: [], users: [saved] }),
    'users.GetFullUser': () => fullUser({}, [saved]),
  });
  const q = await lookupPhone(linked.api, PHONE);
  assert.ok(q.found && q.via === 'saved_contact');
  assert.deepEqual(linked.calls, ['contacts.ResolvePhone', 'users.GetFullUser', 'downloadProfilePhoto small']);
});

test('lookup by phone: otherwise imported under a neutral name, removed at once, and the names read after the removal', async () => {
  const { api, calls, requests } = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': importFinds,
    'contacts.DeleteContacts': deleted,
    'users.GetFullUser': () => fullUser({}, [user({ firstName: 'Camille', lastName: 'Martin' })]),
  });
  const r = await lookupPhone(api, PHONE);
  assert.ok(r.found);
  assert.equal(r.via, 'contact_import');
  assert.equal(r.cleanupFailed, undefined);
  assert.equal(r.profile.firstName, 'Camille');
  assert.equal(r.profile.lastName, 'Martin');
  assert.equal(r.profile.mutualContact, true, 'what Telegram said while they were a contact');
  assert.equal(r.profile.savedAs, undefined);
  assert.deepEqual(calls, ['contacts.ResolvePhone', 'contacts.GetContacts', 'contacts.ImportContacts', 'contacts.DeleteContacts', 'users.GetFullUser', 'downloadProfilePhoto small']);

  const imp = requests[2] as Api.contacts.ImportContacts;
  assert.equal(imp.contacts.length, 1);
  const c = imp.contacts[0] as Api.InputPhoneContact;
  assert.equal(c.phone, PHONE);
  assert.equal(c.firstName, LOOKUP_CONTACT_NAME);
  assert.equal(c.lastName, '');
  assert.ok(!c.clientId.isZero(), 'a random client id');
  const del = requests[3] as Api.contacts.DeleteContacts;
  assert.equal((del.id[0] as Api.InputUser).userId.toString(), ID.toString());

  // When getFullUser is refused, the names come from the removal's answer, never the neutral one.
  const noFull = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': importFinds,
    'contacts.DeleteContacts': deleted,
    'users.GetFullUser': (req) => {
      throw flood(40, req);
    },
  });
  const q = await lookupPhone(noFull.api, PHONE);
  assert.ok(q.found);
  assert.equal(q.profile.firstName, 'Camille');
  assert.equal(q.profile.lastName, 'M.');
  assert.match(q.profile.incomplete ?? '', /wait 40 seconds/);
  assert.equal(noFull.calls.filter((x) => x === 'users.GetFullUser').length, 1, 'not repeated');
});

test('lookup by phone: no account, or hidden by its owner; Telegram limiting imports', async () => {
  // Telegram keeps an imported number in the address book even when it matches no one (to tell
  // when its owner joins): it is removed again by number.
  const none = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': () => new Api.contacts.ImportedContacts({ imported: [], popularInvites: [], retryContacts: [], users: [] }),
    'contacts.DeleteByPhones': (req: Api.contacts.DeleteByPhones) => {
      assert.deepEqual(req.phones, [PHONE]);
      return true;
    },
  });
  assert.deepEqual(await lookupPhone(none.api, PHONE), { found: false });
  assert.deepEqual(none.calls, ['contacts.ResolvePhone', 'contacts.GetContacts', 'contacts.ImportContacts', 'contacts.DeleteByPhones']);

  // That removal refused twice: said, so the user knows the number stays in the address book.
  const stuck = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': () => new Api.contacts.ImportedContacts({ imported: [], popularInvites: [], retryContacts: [], users: [] }),
    'contacts.DeleteByPhones': (req) => {
      throw flood(3000, req);
    },
  });
  const s = await lookupPhone(stuck.api, PHONE);
  assert.ok(!s.found);
  assert.match(s.cleanupFailed ?? '', /wait 3000 seconds/);

  // retry_contacts: nothing was imported, so there is nothing to remove.
  const limited = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': (req: Api.contacts.ImportContacts) => new Api.contacts.ImportedContacts({ imported: [], popularInvites: [], retryContacts: [(req.contacts[0] as Api.InputPhoneContact).clientId], users: [] }),
  });
  assert.deepEqual(await lookupPhone(limited.api, PHONE), { found: false, importLimited: true });
  assert.deepEqual(limited.calls, ['contacts.ResolvePhone', 'contacts.GetContacts', 'contacts.ImportContacts']);
});

test('lookup by phone: a contact whose number is hidden, found only by the import, gets its saved name back and is not deleted', async () => {
  // Saved without their number (added by @username): the contacts check cannot match it.
  const before = user({ contact: true, firstName: 'Camille', lastName: '(archi)', phone: undefined });
  const { api, calls, requests } = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': () => new Api.contacts.Contacts({ contacts: [], savedCount: 0, users: [before] }),
    'contacts.ImportContacts': importFinds,
    'contacts.AddContact': () => new Api.Updates({ updates: [], users: [before], chats: [], date: 0, seq: 0 }),
    'users.GetFullUser': () => fullUser({}, [before]),
  });
  const r = await lookupPhone(api, PHONE);
  assert.ok(r.found);
  assert.equal(r.via, 'saved_contact');
  assert.equal(r.profile.savedAs, 'Camille (archi)');
  assert.equal(r.profile.firstName, undefined);
  assert.equal(r.renameFailed, undefined);
  assert.ok(!calls.includes('contacts.DeleteContacts'), 'the user\'s own contact is kept');
  const add = requests.find((q) => q.className === 'contacts.AddContact') as Api.contacts.AddContact;
  assert.equal(add.firstName, 'Camille');
  assert.equal(add.lastName, '(archi)');
  assert.equal((add.id as Api.InputUser).userId.toString(), ID.toString());
  assert.ok(!add.addPhonePrivacyException, 'the user\'s own number is not shared');

  const refused = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': () => new Api.contacts.Contacts({ contacts: [], savedCount: 0, users: [before] }),
    'contacts.ImportContacts': importFinds,
    'contacts.AddContact': (req) => {
      throw flood(600, req);
    },
    'users.GetFullUser': () => fullUser({}, [before]),
  });
  const q = await lookupPhone(refused.api, PHONE);
  assert.ok(q.found);
  assert.match(q.renameFailed ?? '', /wait 600 seconds/);
  assert.ok(!refused.calls.includes('contacts.DeleteContacts'));
});

test('lookup by phone: a photo the user set for a contact is not shown as theirs', async () => {
  const own = new Api.Photo({ id: bigInt(11), accessHash: bigInt(2), fileReference: Buffer.alloc(0), date: 0, dcId: 4, sizes: [new Api.PhotoSize({ type: 'a', w: 160, h: 160, size: 1200 })] });
  const saved = user({ contact: true, phone: PHONE, photo: new Api.UserProfilePhoto({ photoId: bigInt(12), dcId: 4, personal: true }) });
  const { api, calls } = fakeApi({
    'contacts.ResolvePhone': () => new Api.contacts.ResolvedPeer({ peer: new Api.PeerUser({ userId: ID }), chats: [], users: [saved] }),
    'users.GetFullUser': () => fullUser({ profilePhoto: own, personalPhoto: new Api.Photo({ id: bigInt(12), accessHash: bigInt(3), fileReference: Buffer.alloc(0), date: 0, dcId: 4, sizes: [] }) }, [saved]),
  });
  const r = await lookupPhone(api, PHONE);
  assert.ok(r.found);
  assert.deepEqual(r.profile.photo, { data: PUBLIC_PHOTO, mimeType: 'image/jpeg' }, 'their own photo, not marked public');
  assert.ok(!calls.includes('downloadProfilePhoto small'), 'not the personal photo');
  assert.ok(calls.includes('downloadMedia a'));
});

test('lookup by phone: a FLOOD_WAIT is returned with its wait, never retried', async () => {
  const onImport = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': (req) => {
      throw flood(3600, req);
    },
  });
  const err = await lookupPhone(onImport.api, PHONE).then(
    () => assert.fail('should fail'),
    (e: unknown) => e,
  );
  assert.equal(floodSeconds(err), 3600);
  assert.deepEqual(onImport.calls, ['contacts.ResolvePhone', 'contacts.GetContacts', 'contacts.ImportContacts'], 'no retry, nothing to remove');

  const onResolve = fakeApi({
    'contacts.ResolvePhone': (req) => {
      throw flood(120, req);
    },
  });
  await assert.rejects(lookupPhone(onResolve.api, PHONE), (e: unknown) => floodSeconds(e) === 120);
  assert.deepEqual(onResolve.calls, ['contacts.ResolvePhone']);
});

test('lookup by phone: the temporary contact is removed even when Telegram first refuses', async () => {
  // A short FLOOD_WAIT on the removal: waited once, then removed.
  const short = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': importFinds,
    'contacts.DeleteContacts': (req, nth) => {
      if (nth === 1) throw flood(5, req);
      return deleted(req, nth);
    },
    'users.GetFullUser': () => fullUser(),
  });
  const r = await lookupPhone(short.api, PHONE);
  assert.ok(r.found);
  assert.equal(r.cleanupFailed, undefined);
  assert.deepEqual(short.calls.slice(2, 6), ['contacts.ImportContacts', 'contacts.DeleteContacts', 'sleep 5000', 'contacts.DeleteContacts']);

  // A long one: not waited; the lookup says the contact is still there.
  const long = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': importFinds,
    'contacts.DeleteContacts': (req) => {
      throw flood(900, req);
    },
    'users.GetFullUser': () => fullUser(),
  });
  const q = await lookupPhone(long.api, PHONE);
  assert.ok(q.found);
  assert.match(q.cleanupFailed ?? '', /wait 900 seconds/);
  assert.equal(long.calls.filter((x) => x === 'contacts.DeleteContacts').length, 1);
  assert.ok(!long.calls.some((x) => x.startsWith('sleep')));

  // The connection lost during the import: it may have gone through, so the number is removed.
  const lost = fakeApi({
    'contacts.ResolvePhone': notOccupied,
    'contacts.GetContacts': noContacts,
    'contacts.ImportContacts': () => {
      throw new Error('Connection closed');
    },
    'contacts.DeleteByPhones': (req: Api.contacts.DeleteByPhones) => {
      assert.deepEqual(req.phones, [PHONE]);
      return true;
    },
  });
  await assert.rejects(lookupPhone(lost.api, PHONE), /Connection closed/);
  assert.deepEqual(lost.calls, ['contacts.ResolvePhone', 'contacts.GetContacts', 'contacts.ImportContacts', 'contacts.DeleteByPhones']);
});

test('lookup by username: a person, with the public photo when the main one is hidden', async () => {
  const hidden = user({ photo: undefined, username: undefined, usernames: [new Api.Username({ username: 'cmartin', active: true }), new Api.Username({ username: 'old_name', active: false }), new Api.Username({ username: 'camille_archi', active: true })] });
  const fallbackPhoto = new Api.Photo({
    id: bigInt(1),
    accessHash: bigInt(2),
    fileReference: Buffer.alloc(0),
    date: 0,
    dcId: 4,
    sizes: [new Api.PhotoSize({ type: 'c', w: 640, h: 640, size: 9000 }), new Api.PhotoSize({ type: 'a', w: 160, h: 160, size: 1200 })],
  });
  const { api, calls } = fakeApi({
    'contacts.ResolveUsername': (req: Api.contacts.ResolveUsername) => {
      assert.equal(req.username, 'cmartin');
      return new Api.contacts.ResolvedPeer({ peer: new Api.PeerUser({ userId: ID }), chats: [], users: [hidden] });
    },
    'users.GetFullUser': () => fullUser({ fallbackPhoto, blocked: true }, [hidden]),
  });
  const r = await lookupUsername(api, 'cmartin');
  assert.ok(r.found);
  assert.equal(r.profile.firstName, 'Camille');
  assert.deepEqual(r.profile.usernames, ['cmartin', 'camille_archi'], 'active usernames only');
  assert.equal(r.profile.blockedByMe, true);
  assert.deepEqual(r.profile.photo, { data: PUBLIC_PHOTO, mimeType: 'image/jpeg', public: true });
  assert.deepEqual(calls, ['contacts.ResolveUsername', 'users.GetFullUser', 'downloadMedia a']);

  const saved = fakeApi({
    'contacts.ResolveUsername': () => new Api.contacts.ResolvedPeer({ peer: new Api.PeerUser({ userId: ID }), chats: [], users: [user({ contact: true, firstName: 'Camille archi', lastName: undefined })] }),
    'users.GetFullUser': () => fullUser(),
  });
  const s = await lookupUsername(saved.api, 'camille_m');
  assert.ok(s.found);
  assert.equal(s.profile.savedAs, 'Camille archi');
  assert.equal(s.profile.firstName, undefined);

  const none = fakeApi({
    'contacts.ResolveUsername': () => {
      throw rpc('USERNAME_NOT_OCCUPIED');
    },
  });
  assert.deepEqual(await lookupUsername(none.api, 'nobody_here'), { found: false });
});

test('lookup by username: a public channel, with its description and subscribers, without joining it', async () => {
  const channel = new Api.Channel({
    id: bigInt(555),
    accessHash: bigInt(66),
    title: 'Immo Paris',
    username: 'immoparis',
    broadcast: true,
    verified: true,
    participantsCount: 1200,
    date: 0,
    photo: new Api.ChatPhoto({ photoId: bigInt(3), dcId: 4 }),
  });
  const { api, calls } = fakeApi({
    'contacts.ResolveUsername': () => new Api.contacts.ResolvedPeer({ peer: new Api.PeerChannel({ channelId: bigInt(555) }), chats: [channel], users: [] }),
    'channels.GetFullChannel': (req: Api.channels.GetFullChannel) => {
      assert.equal((req.channel as Api.InputChannel).channelId.toString(), '555');
      return new Api.messages.ChatFull({ fullChat: new Api.ChannelFull({ id: bigInt(555), about: 'Annonces sans agence', participantsCount: 1250 } as ConstructorParameters<typeof Api.ChannelFull>[0]), chats: [channel], users: [] });
    },
  });
  const r = await lookupUsername(api, 'immoparis');
  assert.ok(r.found);
  assert.deepEqual({ ...r.profile, photo: r.profile.photo?.data.toString() }, {
    id: '-100555',
    kind: 'channel',
    title: 'Immo Paris',
    usernames: ['immoparis'],
    members: 1250,
    verified: true,
    scam: undefined,
    fake: undefined,
    about: 'Annonces sans agence',
    photo: 'small-photo',
  });
  assert.deepEqual(calls, ['contacts.ResolveUsername', 'channels.GetFullChannel', 'downloadProfilePhoto small']);
});
