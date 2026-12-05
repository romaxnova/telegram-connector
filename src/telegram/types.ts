/**
 * What the tools see of Telegram: plain values, so they can be tested with a
 * fake connection. client.ts turns GramJS objects into these.
 */

export type ChatKind = 'user' | 'bot' | 'group' | 'channel';

export interface ChatInfo {
  /** Telegram's marked id: users positive, basic groups negative, supergroups and channels -100…. */
  id: string;
  name: string;
  kind: ChatKind;
  username?: string;
  phone?: string;
  /** A person in the account's saved contacts. */
  contact?: boolean;
  unread: number;
  mentions?: number;
  archived: boolean;
  pinned: boolean;
  muted?: boolean;
  /** Unix seconds of the last message. */
  lastDate?: number;
  lastPreview?: string;
  /** The last message was sent by the account itself. */
  lastOut?: boolean;
  members?: number;
}

export type MessageKind = 'text' | 'photo' | 'video' | 'audio' | 'voice' | 'video_note' | 'document' | 'sticker' | 'gif' | 'location' | 'contact' | 'poll' | 'service' | 'other';

export const FILE_KINDS: readonly MessageKind[] = ['photo', 'video', 'audio', 'voice', 'video_note', 'document', 'gif', 'sticker'];

export interface MediaInfo {
  filename?: string;
  mimetype?: string;
  size?: number;
  seconds?: number;
}

export interface MessageInfo {
  id: number;
  chatId: string;
  /** Unix seconds. */
  date: number;
  out: boolean;
  senderName: string;
  senderId?: string;
  kind: MessageKind;
  text?: string;
  media?: MediaInfo;
  replyToId?: number;
  forwardedFrom?: string;
  edited?: boolean;
  /** Links whose shown text hides their address (text links), as phishing uses them. */
  links?: { url: string; text?: string }[];
  /** Inline keyboard (bots): button labels, row by row. */
  buttons?: string[][];
  views?: number;
}

export type FileFilter = 'document' | 'photo' | 'video' | 'audio' | 'voice' | 'media' | 'url';

export interface HistoryOptions {
  limit: number;
  /** Only messages older than this id. */
  beforeId?: number;
  /** Only messages newer than this id. */
  afterId?: number;
  /** Unix seconds bounds. */
  since?: number;
  until?: number;
  /** Oldest first from `since` instead of newest first. */
  fromStart?: boolean;
}

export interface SearchOptions {
  query?: string;
  /** Search in one chat; across all chats when absent. */
  chatId?: string;
  filter?: FileFilter;
  since?: number;
  until?: number;
  limit: number;
  /** Only messages older than this id (paging within one chat). */
  beforeId?: number;
  /** Only messages from this sender (in one chat). */
  fromId?: string;
}

export interface OutgoingFile {
  data: Buffer;
  filename: string;
  mimetype: string;
  caption?: string;
  asDocument?: boolean;
}

export type LinkState =
  | { state: 'needs_api_keys' }
  | { state: 'logged_out' }
  | { state: 'awaiting_code'; phone: string; viaApp: boolean; since: number }
  | { state: 'awaiting_password'; phone: string; hint?: string }
  | { state: 'connecting' }
  | { state: 'open'; since: number; me: { name: string; username?: string; phone?: string; id?: string } }
  | { state: 'error'; message: string };

/** Last seen, as far as the person shows it. */
export type LastSeen =
  | { state: 'online' }
  /** at: unix seconds. */
  | { state: 'offline'; at: number }
  | { state: 'recently' | 'within_week' | 'within_month' | 'long_ago_or_hidden' };

/** What a Telegram account (or a public group or channel found by username) shows to anyone: telegram/lookup.ts. */
export interface PublicProfile {
  /** Telegram's marked id (users positive, channels -100…). */
  id: string;
  kind: ChatKind;
  /** The names as the person set them. Absent when Telegram only showed a contact name the user saved. */
  firstName?: string;
  lastName?: string;
  /** Groups and channels. */
  title?: string;
  /** Active @usernames, the main one first. */
  usernames: string[];
  /** The phone number, when the person lets it be seen ("+…"). */
  phone?: string;
  /** The bio (users) or description (groups and channels). */
  about?: string;
  bot?: boolean;
  premium?: boolean;
  verified?: boolean;
  /** Marked by Telegram as a scam, or as impersonating someone. */
  scam?: boolean;
  fake?: boolean;
  deleted?: boolean;
  /** Telegram's own support account. */
  support?: boolean;
  /** Why Telegram restricts the account, if it does. */
  restricted?: string[];
  lastSeen?: LastSeen;
  /** The profile photo, small; `public` when it is the public photo shown to those who cannot see the main one. */
  photo?: { data: Buffer; mimeType: string; public?: boolean };
  photoError?: string;
  birthday?: { day: number; month: number; year?: number };
  commonChats?: number;
  personalChannel?: { id: string; title: string; username?: string };
  business?: { address?: string; introTitle?: string; introText?: string; hoursTimezone?: string };
  /** Members of a group or subscribers of a channel. */
  members?: number;
  /** The user has blocked this account. */
  blockedByMe?: boolean;
  /** The person has the user's own number in their contacts (Telegram says so for contacts only). */
  mutualContact?: boolean;
  /** The name the user saved them under, when they are in the user's contacts. */
  savedAs?: string;
  /** Details Telegram did not give (e.g. a FLOOD_WAIT on the second request). */
  incomplete?: string;
}

/** The outcome of a phone number lookup. */
export type PhoneLookup =
  | {
      found: true;
      profile: PublicProfile;
      /** phone_link: resolved like a t.me/+number link; contact_import: added as a contact and removed at once; saved_contact: already in the user's contacts. */
      via: 'phone_link' | 'contact_import' | 'saved_contact';
      /** Set when the temporary contact could not be removed: what Telegram said. */
      cleanupFailed?: string;
      /** Set when a contact the import renamed could not get its saved name back: what Telegram said. */
      renameFailed?: string;
    }
  /**
   * importLimited: Telegram put the number in retry_contacts (too many contacts added recently).
   * cleanupFailed: the imported number could not be removed from the address book again.
   */
  | { found: false; importLimited?: boolean; cleanupFailed?: string };

export type UsernameLookup = { found: true; profile: PublicProfile } | { found: false };

/** What tools need from the Telegram connection. */
export interface TelegramPort {
  status(): LinkState;
  /** Every dialog (chat, group, channel, bot), most recent first; cached briefly. */
  dialogs(opts?: { archived?: boolean; refresh?: boolean }): Promise<ChatInfo[]>;
  /** A chat by @username, t.me link or id, also when it is not among the dialogs. */
  resolve(ref: string): Promise<ChatInfo | undefined>;
  history(chatId: string, opts: HistoryOptions): Promise<MessageInfo[]>;
  search(opts: SearchOptions): Promise<MessageInfo[]>;
  /** Whether the account itself ever sent a message in this chat (one search on Telegram, limit 1). */
  wroteIn(chatId: string): Promise<boolean>;
  /** Some messages of a chat by id. */
  messages(chatId: string, ids: number[]): Promise<MessageInfo[]>;
  download(chatId: string, messageId: number): Promise<{ data: Buffer; filename?: string; mimetype?: string }>;
  sendText(chatId: string, text: string, replyTo?: number): Promise<number>;
  sendFile(chatId: string, file: OutgoingFile, replyTo?: number): Promise<number>;
  /** Sends a voice note (Ogg Opus) with its duration and Telegram's packed waveform. */
  sendVoice(chatId: string, note: { ogg: Buffer; seconds: number; waveform: Buffer }, replyTo?: number): Promise<number>;
  markRead(chatId: string): Promise<void>;
  /** Puts an emoji reaction on a message, or removes ours with an empty emoji. */
  react(chatId: string, messageId: number, emoji: string): Promise<void>;
  /** Replaces the text (or a file's caption) of a message the user sent. */
  editText(chatId: string, messageId: number, text: string): Promise<void>;
  /** Deletes a message the user sent, for everyone in the chat. */
  deleteForEveryone(chatId: string, messageId: number): Promise<void>;
  /** Presses an inline button of a bot's message; returns the bot's popup answer, if any. */
  press(chatId: string, messageId: number, button: { text?: string; row?: number; column?: number }): Promise<string | undefined>;
  /** Members of a group (first `limit`). */
  members(chatId: string, limit: number): Promise<{ name: string; username?: string; admin?: boolean }[]>;
  /** Who uses a phone number (international, "+…"), and what they show to anyone; leaves the user's contacts as they were. */
  lookupPhone(phone: string): Promise<PhoneLookup>;
  /** Who uses an @username (without @), and what they show to anyone. */
  lookupUsername(username: string): Promise<UsernameLookup>;
}
