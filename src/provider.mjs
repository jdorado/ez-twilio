import {createHash, randomUUID} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdir, unlink} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fail} from './errors.mjs';
import {phone, sid, sender, senders} from './validation.mjs';

const ORIGIN = 'https://api.twilio.com';
const HANGUP = '<Response><Hangup/></Response>';
const MEDIA_HOST = /\.(?:twilio|twiliocdn)\.com$/;
const DAY = 86400000;
const RECORDING = {type: /^audio\/[a-z0-9.+-]{1,64}$/, wrong: 'Provider returned non-audio media',
  overflow: limit => fail('RECORDING_TOO_LARGE', `Recording exceeds the ${limit} byte limit`, 4, {limit})};
export class Provider {
  constructor(connection, options = {}) {
    this.connection = connection;
    this.fetch = options.fetch ?? fetch;
    this.timeout = options.timeout ?? 12000;
    this.mediaTimeout = options.mediaTimeout ?? 25000; // a whole recording's body, inside the 30 s a client waits
    this.root = `/2010-04-01/Accounts/${connection.accountSid}`;
  }
  authorization() {
    const {apiKeySid, apiKeySecret, accountSid, authToken} = this.connection;
    return `Basic ${Buffer.from(`${apiKeySid ?? accountSid}:${apiKeySecret ?? authToken}`).toString('base64')}`;
  }
  resource(path) {
    // Pagination is untrusted provider input. Credentials never follow a redirect,
    // another origin or another account.
    if (typeof path !== 'string' || !path.startsWith(`${this.root}/`)) throw fail('PROVIDER_RESPONSE', 'Invalid provider resource');
    const url = new URL(path, ORIGIN);
    if (url.origin !== ORIGIN || url.username || url.password || url.hash || !url.pathname.startsWith(`${this.root}/`)) throw fail('PROVIDER_RESPONSE', 'Invalid provider resource');
    return url;
  }
  async request(path, form) {
    const url = this.resource(path);
    let response;
    try {
      response = await this.fetch(url.href, {method: form ? 'POST' : 'GET', redirect: 'error',
        headers: {Authorization: this.authorization(), ...(form ? {'Content-Type': 'application/x-www-form-urlencoded'} : {})},
        ...(form ? {body: new URLSearchParams(form).toString()} : {}), signal: AbortSignal.timeout(this.timeout)});
      const raw = await boundedBody(response);
      let value;
      try { value = JSON.parse(raw); } catch {
        // A read's HTTP status says what happened even when a gateway answers without JSON (a 502 page, an empty
        // 503): a consumer tells a passing fault from a refusal by it. A write keeps PROVIDER_RESPONSE, whose
        // outcome stays uncertain: its status is never read from a body that is not Twilio's.
        if (!response.ok && !form) throw httpFailure(response.status);
        throw fail('PROVIDER_RESPONSE', 'Provider returned invalid JSON');
      }
      if (!response.ok) throw httpFailure(response.status, value);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('PROVIDER_RESPONSE', 'Invalid provider response');
      return value;
    } catch (error) {
      if (error?.exitCode) throw error;
      throw fail('PROVIDER_UNAVAILABLE', 'Twilio request interrupted; read back the existing operation before retrying', 5);
    }
  }
  // Twilio takes a filter's operator as a suffix of its name (`DateSent>`, `DateSent<`) and compares from the start of the
  // given day. `DateSent<` is exclusive in practice (read back on a live account, whatever the Messages page says), like
  // `StartTime<` of a call read. Any other spelling (`DateSent>=`) is ignored without an error: it selected every message a
  // line ever sent or received, so each poll walked the whole history. The last day is inclusive here, so the upper bound is
  // the day after.
  listPath(direction, startDate, endDate, from) {
    const before = new Date(Date.parse(endDate) + DAY).toISOString().slice(0, 10);
    const query = new URLSearchParams({[direction === 'inbound' ? 'To' : 'From']: sender(this.connection, from),
      'DateSent>': startDate, 'DateSent<': before, PageSize: '100'});
    return `${this.root}/Messages.json?${query}`;
  }
  async page(path, resource = 'Messages', field = 'messages') {
    const pathname = `${this.root}/${resource}.json`, noun = field.slice(0, -1);
    if (new URL(path, ORIGIN).pathname !== pathname) throw fail('PROVIDER_RESPONSE', `Invalid ${noun} pagination`);
    const value = await this.request(path);
    if (!Array.isArray(value[field]) || value[field].length > 1000 || !(value.next_page_uri === null || typeof value.next_page_uri === 'string')) throw fail('PROVIDER_RESPONSE', `Invalid ${noun} page`);
    if (value.next_page_uri) {
      const next = new URL(value.next_page_uri, ORIGIN);
      if (next.origin !== ORIGIN || next.pathname !== pathname || !value.next_page_uri.startsWith(`${pathname}?`)) throw fail('PROVIDER_RESPONSE', `Invalid ${noun} pagination`);
    }
    return {[field]: value[field], next: value.next_page_uri};
  }
  async get(messageSid) {
    if (!sid(messageSid, '(?:SM|MM)')) throw fail('INVALID_INPUT', 'Invalid Message SID');
    return this.request(`${this.root}/Messages/${messageSid}.json`);
  }
  // Twilio takes a filter's operator as a suffix of its name (`StartTime>`, `StartTime<`) and compares from the start of
  // the given day. Any other spelling (`StartTime>=`) is ignored without an error: it selected every call a line ever made,
  // so a long-lived line outgrew the page bound for good. The last day is inclusive, so the upper bound is the day after.
  callsPath(direction, startDate, endDate, number) {
    const before = new Date(Date.parse(endDate) + DAY).toISOString().slice(0, 10);
    const query = new URLSearchParams({[direction === 'inbound' ? 'To' : 'From']: sender(this.connection, number),
      'StartTime>': startDate, 'StartTime<': before, PageSize: '100'});
    return `${this.root}/Calls.json?${query}`;
  }
  // The audio is written to a file under `directory` as it arrives, with its size and digest: a recording is never
  // held in memory, so a long call costs the service disk, not the memory its container is limited to.
  // `kind` is what the caller reads: the content type it accepts and its own failures (a recording by default).
  async media(path, limit, directory = join(tmpdir(), 'ez-twilio-media'), kind = RECORDING) {
    // Twilio may redirect media to a signed Twilio CDN URL. Allow one hop,
    // only to https on a Twilio host, and send no credentials to it.
    let url = this.resource(path), redirected = false;
    try {
      for (;;) {
        const response = await this.fetch(url.href, {method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(this.mediaTimeout),
          headers: redirected ? {} : {Authorization: this.authorization()}});
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          const next = location && !redirected && URL.canParse(location, url) ? new URL(location, url) : null;
          if (!next || next.protocol !== 'https:' || next.username || next.password || next.port || !MEDIA_HOST.test(next.hostname)) throw fail('PROVIDER_RESPONSE', 'Unsupported media redirect', 2, next ? {host: next.hostname.slice(0, 100)} : {});
          url = next; redirected = true;
          continue;
        }
        if (!response.ok) { await response.body?.cancel(); throw httpFailure(response.status); }
        const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!kind.type.test(contentType)) { await response.body?.cancel(); throw fail('PROVIDER_RESPONSE', kind.wrong); }
        return {contentType, ...await spoolBytes(response, limit, directory, () => kind.overflow(limit))};
      }
    } catch (error) {
      if (error?.exitCode) throw error;
      throw fail('PROVIDER_UNAVAILABLE', 'Twilio request interrupted', 5);
    }
  }
  async create(payload) {
    return this.request(`${this.root}/Messages.json`, [['From', payload.from], ['To', payload.to], ['Body', payload.text],
      ...(payload.media ?? []).map(url => ['MediaUrl', url]),
      ...(payload.messagingServiceSid ? [['MessagingServiceSid', payload.messagingServiceSid]] : [])]);
  }
  // One Calls create request with inline TwiML: no webhook and no media. Twilio stops ringing after
  // `Timeout` seconds (status no-answer); a pickup runs <Hangup/>. It adds a buffer of a few seconds
  // for some flows, so the observed ring can be longer than `seconds`.
  async createCall(payload) {
    return this.request(`${this.root}/Calls.json`, {From: payload.from, To: payload.to, Timeout: String(payload.seconds), Twiml: HANGUP});
  }
  async getCall(callSid) {
    if (!sid(callSid, 'CA')) throw fail('INVALID_INPUT', 'Invalid Call SID');
    return this.request(`${this.root}/Calls/${callSid}.json`);
  }
  async doctor() {
    const numbers = senders(this.connection);
    let voice = true;
    for (const from of numbers) {
      const value = await this.request(`${this.root}/IncomingPhoneNumbers.json?${new URLSearchParams({PhoneNumber: from, PageSize: '20'})}`);
      if (!Array.isArray(value.incoming_phone_numbers)) throw fail('PROVIDER_RESPONSE', 'Invalid sender readback');
      const number = value.incoming_phone_numbers.find(row => row.phone_number === from && row.account_sid === this.connection.accountSid);
      if (!number || number.capabilities?.sms !== true) throw fail('SENDER_UNAVAILABLE', 'Configured sender is not an SMS-capable number in this account', 4);
      voice &&= number.capabilities?.voice === true;
    }
    // `voice`: every configured number can place a ring. False does not fail the SMS checks.
    return {accountSid: this.connection.accountSid, senders: numbers, ...(numbers.length === 1 ? {sender: numbers[0]} : {}), sms: true, voice};
  }
}

async function spoolBytes(response, limit, directory, overflow) {
  const reader = response.body?.getReader();
  if (!reader) throw fail('PROVIDER_RESPONSE', 'Provider response body missing');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const file = join(directory, `${randomUUID()}.part`), out = createWriteStream(file, {mode: 0o600}), hash = createHash('sha256');
  let bytes = 0;
  const failed = new Promise((_, reject) => out.on('error', reject)); // a disk error between waits is still this call's failure
  failed.catch(() => {});
  try {
    for (;;) {
      const {done, value} = await Promise.race([reader.read(), failed]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) { await reader.cancel(); throw overflow(); }
      hash.update(value);
      if (!out.write(value)) await Promise.race([once(out, 'drain'), failed]);
    }
    out.end();
    await Promise.race([once(out, 'finish'), failed]);
    return {file, bytes, sha256: hash.digest('hex')};
  } catch (error) {
    await new Promise(resolve => { out.once('close', resolve); out.destroy(); }); // closed before it is removed: an open still pending would recreate it
    await unlink(file).catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}
const boundedBody = async response => new TextDecoder().decode(await boundedBytes(response, 2 * 1024 * 1024, () => fail('PROVIDER_RESPONSE', 'Provider response exceeds size limit')));
async function boundedBytes(response, limit, overflow) {
  let bytes = 0;
  const chunks = [], reader = response.body?.getReader();
  if (!reader) throw fail('PROVIDER_RESPONSE', 'Provider response body missing');
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) { await reader.cancel(); throw overflow(); }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { reader.releaseLock(); }
}

function httpFailure(status, value) {
  const auth = status === 401 || status === 403;
  return fail(auth ? 'PROVIDER_AUTH' : 'PROVIDER_HTTP', `Twilio returned HTTP ${status}`, auth ? 3 : 2,
    {httpStatus: status, definitive: status >= 400 && status < 500 && status !== 408, ...(Number.isSafeInteger(value?.code) ? {providerCode: value.code} : {})});
}

// Our own number is always E.164. The other party may be a short code or an alphanumeric
// sender: real captured traffic, not an invalid record that would freeze coverage.
const party = value => typeof value === 'string' && /^(?:\d{3,8}|(?=.*[A-Za-z])[A-Za-z0-9 ._-]{1,11})$/.test(value) ? value : phone(value);

export function message(raw, connection, now = Date.now()) {
  if (!raw || !sid(raw.sid, '(?:SM|MM)') || raw.account_sid !== connection.accountSid ||
      !['inbound', 'outbound-api', 'outbound-call', 'outbound-reply'].includes(raw.direction)) throw fail('PROVIDER_RESPONSE', 'Invalid message identity');
  const inbound = raw.direction === 'inbound';
  const from = inbound ? party(raw.from) : phone(raw.from), to = inbound ? phone(raw.to) : party(raw.to);
  if (!senders(connection).includes(inbound ? to : from)) throw fail('PROVIDER_RESPONSE', 'Message is outside the configured senders');
  if (typeof raw.body !== 'string' || raw.body.length > 32000 || !Number.isFinite(Date.parse(raw.date_created)) ||
      !/^[a-z_]{1,32}$/.test(raw.status) || !/^\d{1,3}$/.test(String(raw.num_media ?? 0))) throw fail('PROVIDER_RESPONSE', 'Invalid message fields');
  return {id: raw.sid, accountSid: raw.account_sid, from, to, direction: raw.direction, body: raw.body,
    createdAt: new Date(raw.date_created).toISOString(), sentAt: raw.date_sent && Number.isFinite(Date.parse(raw.date_sent)) ? new Date(raw.date_sent).toISOString() : null,
    updatedAt: raw.date_updated && Number.isFinite(Date.parse(raw.date_updated)) ? new Date(raw.date_updated).toISOString() : new Date(raw.date_created).toISOString(),
    capturedAt: new Date(now).toISOString(), status: raw.status, errorCode: Number.isSafeInteger(raw.error_code) ? raw.error_code : null,
    mediaCount: Number(raw.num_media ?? 0), unsupported: Number(raw.num_media ?? 0) > 0};
}
