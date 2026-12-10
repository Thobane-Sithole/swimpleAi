// "Call my phone": the website posts a phone number here and Twilio rings it.
// When the person answers, Twilio fetches /api/voice and the live conversation
// with Swimple starts (the same flow as calling the Twilio number yourself).
//
// Vercel env vars:
//   TWILIO_ACCOUNT_SID       Account SID from the Twilio Console home page
//   TWILIO_AUTH_TOKEN        Auth Token from the same page
//   TWILIO_PHONE_NUMBER      Your Twilio number, e.g. +17372508034
//   SWIMPLE_ALLOWED_CALLERS  Numbers this button may ring, e.g. +27630474611
//                            (required: the page is public, so without a list
//                            anyone could make your account call any number)
import { normalizeNumber, isE164, allowedNumbers } from '../lib/phone.js';

// Log every outcome (numbers masked) so a failed press can be diagnosed from Vercel logs.
const mask = n => (n ? String(n).slice(0, 4) + '…' + String(n).slice(-2) : '(empty)');

export default async function handler(req, res) {
  // GET tells phones which number to dial (the same number callers already use).
  if (req.method === 'GET') {
    const dial = normalizeNumber(process.env.TWILIO_PHONE_NUMBER);
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json({ dial: isE164(dial) ? dial : null });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = normalizeNumber(process.env.TWILIO_PHONE_NUMBER);
  if (!sid || !token || !from) {
    console.log('call: not configured', { sid: !!sid, token: !!token, from: !!from });
    return res.status(503).json({ error: 'Phone calls are not set up on the server yet.' });
  }

  const to = normalizeNumber(req.body?.to);
  if (!isE164(to)) {
    console.log('call: rejected format', mask(to));
    return res.status(400).json({ error: 'Enter your number in international format, e.g. +27631234567.' });
  }
  const allowed = allowedNumbers();
  if (!allowed.length || !allowed.includes(to)) {
    console.log('call: not on allowlist', mask(to), 'allowlist:', allowed.map(mask));
    return res.status(403).json({ error: "Swimple isn't allowed to call that number." });
  }

  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const voiceUrl = `${proto}://${host}/api/voice`;

  const createCall = async params => {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(params),
    });
    return { twilio: r, data: await r.json().catch(() => ({})) };
  };

  try {
    console.log('call: dialing', mask(to), 'from', mask(from));
    let { twilio, data } = await createCall({ To: to, From: from, Url: voiceUrl, Method: 'POST' });
    console.log('call: attempt 1 (Url)', twilio.status, data?.code, data?.message);
    // Trial accounts may not pass their own Url (only Twilio's sample ones) but do
    // allow custom TwiML, so hand Twilio a <Redirect> to the same voice endpoint.
    if (!twilio.ok && /trial/i.test(data?.message || '')) {
      const twiml = `<Response><Redirect method="POST">${voiceUrl.replace(/&/g, '&amp;')}</Redirect></Response>`;
      ({ twilio, data } = await createCall({ To: to, From: from, Twiml: twiml }));
      console.log('call: attempt 2 (Twiml)', twilio.status, data?.code, data?.message);
      if (!twilio.ok && /trial/i.test(data?.message || '')) {
        ({ twilio, data } = await createCall({ To: to, Twiml: twiml }));
        console.log('call: attempt 3 (Twiml, no From)', twilio.status, data?.code, data?.message);
      }
    }
    if (!twilio.ok) {
      console.error('Twilio call error:', twilio.status, data?.code, data?.message);
      return res.status(502).json({ error: data?.message || `Twilio error ${twilio.status}` });
    }
    console.log('call: created', data.sid, data.status);
    return res.status(200).json({ ok: true, status: data.status });
  } catch (err) {
    console.error('Twilio call error:', err?.message);
    return res.status(502).json({ error: 'Could not reach Twilio.' });
  }
}
