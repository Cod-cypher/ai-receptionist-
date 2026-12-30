#!/usr/bin/env node
/**
 * Talk to the receptionist from this laptop: `npm run talk` (the API already
 * running) or `npm run dev:localcall` (starts the API, then this).
 *
 * A page on http://127.0.0.1:3010 takes the microphone and plays the
 * receptionist. This script stands where Twilio stands on a phone call:
 *
 *   POST /api/telephony/twilio/voice   signed as Twilio signs it, so the call
 *                                       is made, greeted and journalled as a
 *                                       phone call is
 *   the media stream from its TwiML    the microphone as phone audio (mu-law,
 *                                       8 kHz, 20 ms frames), the receptionist's
 *                                       audio to the speaker; marks sent back
 *                                       when played, cleared on a clear
 *   the <Redirect> after the stream    when the receptionist ends the call
 *   POST /status completed              when the call is over
 *
 * Then, as with a phone call, the journal lands in CALL_JOURNAL_DIR, and
 * `npm run call:audio` (free, local) writes transcript.txt and decisions.txt;
 * the transcript is shown on the page.
 *
 * Saves Twilio's minutes and the phone. Deepgram, the models and the voice are
 * billed as on a phone call.
 *
 * Flags: --port <api port>  --listen <page port, 3010>  --from <caller id>
 *        --to <business number>  --open (open the page in the browser)
 */

import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer, get as httpGet } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');
const dotenv = require('dotenv');
const pg = require('pg');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HERE = join(ROOT, 'scripts', 'talk');
const WINDOWS = process.platform === 'win32';
dotenv.config({ path: join(ROOT, '.env'), quiet: true });

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const API_PORT = Number(flag('port') ?? process.env.PORT ?? 3000);
const PAGE_PORT = Number(flag('listen') ?? process.env.TALK_PORT ?? 3010);
/** The caller ID the call comes from: a made-up number (555-01xx is never assigned), unless given. */
const FROM = flag('from') ?? process.env.TALK_CALLER_NUMBER ?? '+12145550123';
const API = `http://127.0.0.1:${API_PORT}`;
/** 127.0.0.1, not localhost: localhost can find ::1 first here; either is a secure origin for the microphone. */
const PAGE = `http://127.0.0.1:${PAGE_PORT}`;
const JOURNAL_WAIT_MS = 60_000;

/** Under dev.mjs every line is tagged "talk" already. */
const log = (line) => process.stdout.write(`${process.env.TALK_TAGGED ? line.replace(/^talk: /, '') : line}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/* -------------------------------------------------------------------------- */
/*  Twilio's side of the webhooks                                             */
/* -------------------------------------------------------------------------- */

/** Twilio's request signature: HMAC-SHA1 of the URL and the sorted form fields, base64. */
function sign(url, params) {
  const data = Object.keys(params)
    .sort()
    .reduce((text, key) => text + key + params[key], url);
  return createHmac('sha1', process.env.TWILIO_AUTH_TOKEN ?? '').update(Buffer.from(data, 'utf-8')).digest('base64');
}

/**
 * The API checks a signature against PUBLIC_BASE_URL as it was given it: the
 * tunnel's from .env, or localhost when started without one. Each is tried, and
 * the one that worked first next time. A refused signature changes nothing.
 */
let workingBase = null;
function signingBases() {
  const bases = [workingBase, process.env.PUBLIC_BASE_URL, `http://localhost:${API_PORT}`, `http://127.0.0.1:${API_PORT}`];
  return [...new Set(bases.filter(Boolean).map((base) => base.replace(/\/+$/, '')))];
}

async function webhook(pathAndQuery, params) {
  const body = new URLSearchParams(params).toString();
  let refused = '';
  for (const base of signingBases()) {
    const response = await fetch(`${API}${pathAndQuery}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(base + pathAndQuery, params) },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    if (response.status === 403) {
      refused = text.slice(0, 200);
      continue;
    }
    if (!response.ok) throw new Error(`${pathAndQuery.split('?')[0]} answered ${response.status}: ${text.slice(0, 300)}`);
    workingBase = base;
    return text;
  }
  throw new Error(`the API refused the signature (${refused}). Is TWILIO_AUTH_TOKEN in .env the one the API was started with?`);
}

const unescapeXml = (text) => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** What the voice webhook's TwiML asks of Twilio: the stream and its parameters, and where to go after it. */
function readTwiml(twiml) {
  const url = /<Stream\s+url="([^"]+)"/.exec(twiml)?.[1];
  const params = {};
  for (const [, name, value] of twiml.matchAll(/<Parameter\s+name="([^"]*)"\s+value="([^"]*)"\s*\/>/g)) params[unescapeXml(name)] = unescapeXml(value);
  const redirect = /<Redirect[^>]*>([^<]+)<\/Redirect>/.exec(twiml)?.[1];
  const said = [...twiml.matchAll(/<Say[^>]*>([^<]*)<\/Say>/g)].map(([, text]) => unescapeXml(text)).join(' ');
  const local = (raw) => {
    const parsed = new URL(unescapeXml(raw));
    return parsed.pathname + parsed.search;
  };
  return { stream: url ? local(url) : null, params, after: redirect ? local(redirect) : null, said };
}

/* -------------------------------------------------------------------------- */
/*  The business and the API                                                  */
/* -------------------------------------------------------------------------- */

/** The number a phone call would have dialled: the one connected to Twilio, or else the first routed. */
async function businessNumber() {
  const given = flag('to') ?? process.env.TALK_BUSINESS_NUMBER;
  if (given) return { number: given, name: null };
  const db = new pg.Client({ connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL });
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT p.e164, b.name FROM phone_numbers p JOIN businesses b ON b.id = p.business_id
        ORDER BY (p.provider_sid IS NULL), p.e164 LIMIT 1`,
    );
    if (!rows[0]) throw new Error('no phone number is routed to a business (npm run seed, or --to <number>)');
    return { number: rows[0].e164, name: rows[0].name };
  } finally {
    await db.end().catch(() => undefined);
  }
}

async function apiUp() {
  try {
    const response = await fetch(`${API}/health`, { signal: AbortSignal.timeout(4_000) });
    const body = await response.json();
    return body?.database === 'up' ? null : `database ${body?.database ?? 'unknown'}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/* -------------------------------------------------------------------------- */
/*  After the call: the journal, the transcript                               */
/* -------------------------------------------------------------------------- */

async function waitForJournal(callId) {
  const dir = process.env.CALL_JOURNAL_DIR;
  if (!dir || !callId) return null;
  const deadline = Date.now() + JOURNAL_WAIT_MS;
  while (Date.now() < deadline) {
    // Written whole under another name and renamed, so a .jsonl that is there is complete.
    const found = existsSync(dir) ? readdirSync(dir).find((name) => name.startsWith(callId) && name.endsWith('.jsonl')) : undefined;
    if (found) return join(dir, found);
    await sleep(1_000);
  }
  return null;
}

function runCallAudio(journal) {
  return new Promise((done) => {
    const child = spawn('npm', ['run', '-s', 'call:audio', '-w', '@towai/api', '--', journal], { cwd: ROOT, shell: WINDOWS, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (code) => done({ code, output }));
    child.on('error', (error) => done({ code: -1, output: error.message }));
  });
}

/* -------------------------------------------------------------------------- */
/*  One call                                                                  */
/* -------------------------------------------------------------------------- */

let business = null;
let busy = false;

async function runCall(browser) {
  const toPage = (message) => browser.readyState === WebSocket.OPEN && browser.send(JSON.stringify(message));
  if (busy) {
    toPage({ type: 'ended', text: 'A call is already going on in another tab.' });
    browser.close();
    return;
  }
  busy = true;
  const callSid = `CA${randomBytes(16).toString('hex')}`;
  const streamSid = `MZ${randomBytes(16).toString('hex')}`;
  const startedAt = Date.now();

  let twiml;
  try {
    twiml = readTwiml(await webhook('/api/telephony/twilio/voice', { CallSid: callSid, From: FROM, To: business.number, CallStatus: 'ringing', Direction: 'inbound' }));
  } catch (error) {
    log(`talk: the call was not taken: ${error.message}`);
    toPage({ type: 'ended', text: `The API did not take the call: ${error.message}` });
    busy = false;
    browser.close();
    return;
  }
  if (!twiml.stream) {
    const text = `The API answered without a media stream${twiml.said ? `, saying "${twiml.said}"` : ''}. Is VOICE_PIPELINE=cascade (or chatgpt) in .env?`;
    log(`talk: ${text}`);
    toPage({ type: 'ended', text });
    busy = false;
    browser.close();
    return;
  }
  const callId = twiml.params.callId;
  log(`talk: call ${callId} started`);

  const api = new WebSocket(`ws://127.0.0.1:${API_PORT}${twiml.stream}`);
  let sequence = 0;
  let chunk = 0;
  let endedBy = null;
  let finished = false;
  const toApi = (message) => api.readyState === WebSocket.OPEN && api.send(JSON.stringify({ ...message, sequenceNumber: String(++sequence) }));

  api.on('open', () => {
    api.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
    toApi({
      event: 'start',
      streamSid,
      start: {
        accountSid: 'AClocaltalk',
        streamSid,
        callSid,
        tracks: ['inbound'],
        customParameters: twiml.params,
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
      },
    });
    toPage({ type: 'status', text: 'Connected. The receptionist is answering…' });
  });
  api.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (message.event === 'media' && message.media?.payload) toPage({ type: 'media', payload: message.media.payload });
    else if (message.event === 'mark' && message.mark?.name) toPage({ type: 'mark', name: message.mark.name });
    else if (message.event === 'clear') toPage({ type: 'clear' });
  });
  api.on('error', (error) => log(`talk: the stream failed: ${error.message}`));
  api.on('close', () => void finish(endedBy ?? 'receptionist'));

  const hangUp = () => {
    if (endedBy) return;
    endedBy = 'caller';
    toApi({ event: 'stop', streamSid, stop: { accountSid: 'AClocaltalk', callSid } });
    api.close();
    // A socket that is not open yet closes without a close event of its own being sure to follow.
    setTimeout(() => void finish('caller'), 2_000);
  };

  browser.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (message.type === 'media' && !endedBy) {
      chunk += 1;
      toApi({ event: 'media', streamSid, media: { track: 'inbound', chunk: String(chunk), timestamp: String(chunk * 20), payload: message.payload } });
    } else if (message.type === 'mark' && message.name) toApi({ event: 'mark', streamSid, mark: { name: message.name } });
    else if (message.type === 'hangup') hangUp();
  });
  browser.on('close', hangUp);

  async function finish(by) {
    if (finished) return;
    finished = true;
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    log(`talk: call ${callId} ended by the ${by} after ${seconds} s`);
    if (by === 'receptionist') {
      toPage({ type: 'ended', text: 'The receptionist ended the call. Waiting for the transcript…' });
      // As Twilio does when the stream closes: on to the <Redirect> after it.
      if (twiml.after) {
        try {
          const after = readTwiml(await webhook(twiml.after, { CallSid: callSid, From: FROM, To: business.number, CallStatus: 'in-progress' }));
          if (after.said) toPage({ type: 'status', text: `Twilio's voice would now say: "${after.said}" Waiting for the transcript…` });
        } catch (error) {
          log(`talk: after the stream: ${error.message}`);
        }
      }
    }
    await webhook('/api/telephony/twilio/status', { CallSid: callSid, From: FROM, To: business.number, CallStatus: 'completed', CallDuration: String(seconds) }).catch((error) => log(`talk: status: ${error.message}`));
    busy = false;

    const journal = await waitForJournal(callId);
    if (!journal) {
      const why = process.env.CALL_JOURNAL_DIR ? `no journal for it in ${process.env.CALL_JOURNAL_DIR} after ${JOURNAL_WAIT_MS / 1000} s` : 'CALL_JOURNAL_DIR is not set, so no journal is kept';
      log(`talk: ${why}`);
      toPage({ type: 'status', text: `Call over: ${why}. npm run call:trace -- latest reads it from the database.` });
      browser.close();
      return;
    }
    const { code, output } = await runCallAudio(journal);
    const folder = journal.replace(/\.jsonl$/, '-turns');
    const transcriptFile = join(folder, 'transcript.txt');
    const decisionsFile = join(folder, 'decisions.txt');
    if (code === 0 && existsSync(transcriptFile)) {
      const transcript = readFileSync(transcriptFile, 'utf8');
      log(`\n${transcript.trim()}\n`);
      log(`talk: transcript  ${transcriptFile}`);
      if (existsSync(decisionsFile)) log(`talk: decisions   ${decisionsFile}`);
      toPage({ type: 'status', text: 'Call over.' });
      toPage({ type: 'transcript', title: 'Transcript', path: transcriptFile, text: transcript });
      if (existsSync(decisionsFile)) toPage({ type: 'transcript', title: 'Decisions', path: decisionsFile, text: readFileSync(decisionsFile, 'utf8') });
    } else {
      log(`talk: call:audio failed (${code}):\n${output.slice(-1500)}`);
      toPage({ type: 'status', text: `Call over. The transcript could not be written; journal ${journal}` });
    }
    browser.close();
  }
}

/* -------------------------------------------------------------------------- */
/*  The page                                                                  */
/* -------------------------------------------------------------------------- */

const FILES = {
  '/': ['page.html', 'text/html; charset=utf-8'],
  '/mulaw.mjs': ['mulaw.mjs', 'text/javascript; charset=utf-8'],
};

function openInBrowser(url) {
  const [command, commandArgs] = WINDOWS ? ['explorer.exe', [url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(command, commandArgs, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
}

/** Whether the page at this address is a talk page (from an earlier run), not something else on the port. */
function talkPageAlreadyOn(url) {
  // Not fetch: its kept-alive connection, still closing at process.exit, trips a libuv assertion on Windows.
  return new Promise((resolve) => {
    const request = httpGet(url, { agent: false, timeout: 2_000 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (part) => (body += part));
      response.on('end', () => resolve(response.statusCode === 200 && body.includes('<title>Talk to the receptionist</title>')));
      response.on('error', () => resolve(false));
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

async function main() {
  if (!process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_VALIDATE_SIGNATURE !== 'false') {
    log('talk: TWILIO_AUTH_TOKEN is not set in .env, and the API checks Twilio signatures: it would refuse every call.');
    process.exit(1);
  }
  const down = await apiUp();
  if (down) {
    log(`talk: the API is not answering on ${API} (${down}).`);
    log('talk: start it with   npm run dev:localcall   (the API and this page together)');
    process.exit(1);
  }
  try {
    business = await businessNumber();
  } catch (error) {
    log(`talk: could not find the business's number: ${error.message}`);
    process.exit(1);
  }

  const server = createServer((request, response) => {
    const file = FILES[new URL(request.url ?? '/', PAGE).pathname];
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-store' });
    response.end(readFileSync(join(HERE, file[0])));
  });
  const sockets = new WebSocketServer({ server, path: '/call' });
  sockets.on('connection', (browser) => void runCall(browser));
  // The socket server passes on the HTTP server's errors; the handler below deals with them.
  sockets.on('error', () => undefined);
  server.on('error', async (error) => {
    if (error.code === 'EADDRINUSE' && (await talkPageAlreadyOn(PAGE))) {
      // A talk page from an earlier run still holds the port (a terminal closed without Ctrl+C, a
      // background run). It talks to the same API, so it is used rather than ending in a crash.
      log(`talk: a talk page from an earlier run is already open on ${PAGE}: using that one`);
      log('talk: it runs the code it was started with; stop it to pick up changes to this script');
      if (args.includes('--open')) openInBrowser(PAGE);
      process.exit(0);
    }
    log(`talk: could not listen on ${PAGE}: ${error.message} (--listen <port> for another)`);
    process.exit(1);
  });
  server.listen(PAGE_PORT, '127.0.0.1', () => {
    log(`talk: open ${PAGE} and press Call  (${business.name ?? 'the business'} at ${business.number}, calling from ${FROM})`);
    log('talk: use headphones; Ctrl+C to stop');
    if (args.includes('--open')) openInBrowser(PAGE);
  });
}

void main();
