import {unlink} from 'node:fs/promises';
import {fail} from './errors.mjs';
import {message} from './provider.mjs';
import {sid} from './validation.mjs';

// Bounded, read-only pass-through of the media a message carried (MMS). Nothing is journaled: Twilio retains it.
// A carrier holds one MMS to a few MiB in all, so one item above the bound is not what a phone sent.
const MAX_MEDIA = 8 * 1024 * 1024, MAX_ITEMS = 20;
const TYPE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+_-]{0,63}$/;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const orMissing = async work => {
  try { return await work; } catch (error) { throw error?.details?.httpStatus === 404 ? fail('NOT_FOUND', 'Message or media not found') : error; }
};

function item(raw, connection, messageSid) {
  if (!raw || typeof raw !== 'object' || !sid(raw.sid, 'ME') || raw.account_sid !== connection.accountSid ||
      !sid(raw.parent_sid, '(?:SM|MM)') || !same(raw.parent_sid, messageSid)) throw fail('PROVIDER_RESPONSE', 'Invalid media identity');
  // The type is what the sender's carrier declared: descriptive, never proof of what the bytes are.
  const contentType = typeof raw.content_type === 'string' ? raw.content_type.split(';')[0].trim().toLowerCase() : '';
  if (!TYPE.test(contentType)) throw fail('PROVIDER_RESPONSE', 'Invalid media fields');
  return {sid: raw.sid, messageSid: raw.parent_sid, contentType};
}

// `media --message SID`: what the message carried. With `--sid`, one item's bytes, left in a file (`file`, with its
// size and digest) that the service streams as base64 and removes. The message must be on a configured number.
export async function messageMedia(provider, connection, args, directory) {
  if (!sid(args.message, '(?:SM|MM)')) throw fail('INVALID_INPUT', 'Invalid Message SID');
  if (args.sid !== undefined && !sid(args.sid, 'ME')) throw fail('INVALID_INPUT', 'Invalid Media SID');
  const parent = message(await orMissing(provider.get(args.message)), connection);
  if (!same(parent.id, args.message)) throw fail('PROVIDER_RESPONSE', 'Message readback returned another SID');
  const base = `${provider.root}/Messages/${args.message}/Media`;
  if (args.sid === undefined) {
    const page = await orMissing(provider.page(`${base}.json?PageSize=${MAX_ITEMS}`, `Messages/${args.message}/Media`, 'media_list'));
    if (page.next || page.media_list.length > MAX_ITEMS) throw fail('PROVIDER_RESPONSE', 'Message has more media than a read can bound');
    return {message: parent.id, media: page.media_list.map(raw => item(raw, connection, args.message))};
  }
  const row = item(await orMissing(provider.request(`${base}/${args.sid}.json`)), connection, args.message);
  if (!same(row.sid, args.sid)) throw fail('PROVIDER_RESPONSE', 'Media readback returned another SID');
  const {contentType, file, bytes, sha256} = await orMissing(provider.media(`${base}/${args.sid}`, MAX_MEDIA, directory, {type: TYPE,
    wrong: 'Provider returned media of an invalid type', overflow: () => fail('MEDIA_TOO_LARGE', `Media exceeds the ${MAX_MEDIA} byte limit`, 4, {limit: MAX_MEDIA})}));
  if (!bytes) { await unlink(file).catch(() => {}); throw fail('PROVIDER_RESPONSE', 'Provider returned empty media'); }
  return {sid: row.sid, messageSid: row.messageSid, contentType, bytes, sha256, file};
}
