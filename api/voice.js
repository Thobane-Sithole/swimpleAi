// Twilio voice webhook: call your Twilio number and talk to Swimple live.
//
// Twilio setup: Phone Numbers → your number → Voice → "A call comes in":
//   Webhook, HTTP POST, https://<your-site>/api/voice
// Vercel env vars:
//   TWILIO_AUTH_TOKEN        (required) verifies requests really come from Twilio
//   SWIMPLE_ALLOWED_CALLERS  (recommended) comma-separated numbers in +27821234567 form
//   SWIMPLE_CALL_VOICE       (optional) Twilio <Say> voice, default Polly.Joanna-Neural
//
// Each turn: Twilio transcribes what the caller said (<Gather input="speech">) and
// posts it here; we ask Claude and speak the answer back. Twilio waits at most
// 15 seconds for each reply, so phone answers are kept short.
import crypto from 'crypto';
import { chatReply } from '../lib/chat.js';
import { normalizeNumber, allowedNumbers } from '../lib/phone.js';

const VOICE = process.env.SWIMPLE_CALL_VOICE || 'Polly.Joanna-Neural';
const LANG = 'en-US';
const MAX_HISTORY = 4;        // messages carried between turns (in the callback URL)
const MAX_HISTORY_CHARS = 300;
const MAX_SILENCES = 2;       // hang up after this many silent turns in a row
const GOODBYE = /^(ok(ay)?[,.]?\s*)?(bye|goodbye|good bye|hang up|end (the )?call|that'?s all|no thanks?)\b/i;

const xml = s => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Strip anything that sounds bad when read aloud. */
const speakable = s => String(s)
  .replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
  .replace(/^\s*[-*•]\s+/gm, '').replace(/^#+\s*/gm, '')
  .replace(/https?:\/\/\S+/g, '')
  .replace(/\s{2,}/g, ' ').trim();

function encodeHistory(history) {
  const trimmed = history.slice(-MAX_HISTORY).map(m => [m.role === 'user' ? 'u' : 'a', m.content.slice(0, MAX_HISTORY_CHARS)]);
  return Buffer.from(JSON.stringify(trimmed)).toString('base64url');
}
function decodeHistory(h) {
  try {
    const arr = JSON.parse(Buffer.from(String(h || ''), 'base64url').toString('utf8'));
    return Array.isArray(arr)
      ? arr.filter(x => Array.isArray(x) && typeof x[1] === 'string')
          .map(([r, c]) => ({ role: r === 'u' ? 'user' : 'assistant', content: c }))
      : [];
  } catch { return []; }
}

/** Twilio request validation: HMAC-SHA1 of the full URL + sorted POST params. */
function isFromTwilio(req, params) {
  const token = process.env.TWILIO_AUTH_TOKEN;
  const sig = req.headers['x-twilio-signature'];
  if (!token || !sig) return false;
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const url = `${proto}://${host}${req.url}`;
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const expected = crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf8')).digest('base64');
  const a = Buffer.from(String(sig)), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// On a call Swimple placed ("Call my phone" on the website, Direction=outbound-api)
// the person is the To side; on a call to the Twilio number they are the From side.
const isOutbound = p => String(p.Direction || '').startsWith('outbound');

function callerAllowed(p) {
  const list = allowedNumbers();
  const person = normalizeNumber(isOutbound(p) ? p.To : p.From);
  return !list.length || list.includes(person);
}

function locationFromCall(p) {
  const side = isOutbound(p) ? 'To' : 'From';
  const country = String(p[`${side}Country`] || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return undefined;
  const loc = { type: 'approximate', country };
  if (p[`${side}City`]) loc.city = String(p[`${side}City`]);
  if (p[`${side}State`]) loc.region = String(p[`${side}State`]);
  return loc;
}

function say(text) {
  return `<Say voice="${xml(VOICE)}" language="${LANG}">${xml(text)}</Say>`;
}

/** Speak `prompt`, then listen; Twilio posts the transcript back to this endpoint. */
function listen(prompt, history, silences = 0) {
  const action = `/api/voice?h=${encodeHistory(history)}&s=${silences}`;
  return `<Gather input="speech" action="${xml(action)}" method="POST" language="${LANG}" ` +
    `speechTimeout="auto" speechModel="phone_call" enhanced="true" actionOnEmptyResult="true">` +
    (prompt ? say(prompt) : '') + `</Gather>`;
}

function send(res, body, status = 200) {
  res.setHeader('Content-Type', 'text/xml');
  res.status(status).send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).send('Method not allowed');
  const params = req.body && typeof req.body === 'object' ? req.body : {};

  const m = n => (n ? String(n).slice(0, 4) + '…' + String(n).slice(-2) : '-');
  console.log('voice: webhook', params.Direction, params.CallStatus, 'from', m(params.From), 'to', m(params.To),
    params.SpeechResult ? 'speech' : 'no-speech');
  if (!isFromTwilio(req, params)) {
    console.log('voice: rejected, Twilio signature check failed');
    return res.status(403).send('Forbidden');
  }
  if (!callerAllowed(params)) {
    console.log('voice: rejected, number not on allowlist');
    return send(res, say('Sorry, this line is private. Goodbye.') + '<Hangup/>');
  }

  const history = decodeHistory(req.query?.h);
  const silences = Number(req.query?.s) || 0;
  const firstTurn = !('h' in (req.query || {}));
  const speech = String(params.SpeechResult || '').trim();

  if (firstTurn) {
    const hello = isOutbound(params)
      ? "Hi, it's Swimple, calling from the website. What can I help you with?"
      : "Hi, it's Swimple. What can I help you with?";
    return send(res, listen(hello, []));
  }

  if (!speech) {
    if (silences + 1 >= MAX_SILENCES) {
      return send(res, say("I didn't hear anything, so I'll hang up. Call back any time. Bye!") + '<Hangup/>');
    }
    return send(res, listen("Sorry, I didn't catch that. What would you like to know?", history, silences + 1));
  }

  if (GOODBYE.test(speech)) {
    return send(res, say('Thanks for calling. Goodbye!') + '<Hangup/>');
  }

  const messages = [...history, { role: 'user', content: speech }];
  try {
    const reply = speakable(await chatReply({
      messages, channel: 'phone', location: locationFromCall(params),
    })) || "Sorry, I don't have an answer for that.";
    return send(res, listen(reply, [...messages, { role: 'assistant', content: reply }]));
  } catch (err) {
    console.error('Voice chat error:', err?.message);
    return send(res, listen('Sorry, something went wrong on my side. Could you ask that again?', history));
  }
}
