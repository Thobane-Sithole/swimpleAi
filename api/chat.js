import Anthropic from '@anthropic-ai/sdk';
import { chatReply, locationFromHeaders } from '../lib/chat.js';

// POST {messages, agent, doc, channel, stream}
//   default        -> {reply}
//   stream: true   -> NDJSON lines: {"t": "<text so far chunk>"} ... then {"done": true, "reply": "..."}
//                     (the website's voice call speaks each sentence as soon as it arrives)
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const { messages, agent, doc, channel, stream } = req.body ?? {};
  const input = { messages, agent, doc, channel: channel === 'voice' ? 'voice' : 'web', location: locationFromHeaders(req.headers) };

  if (stream) {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' });
    try {
      const reply = await chatReply({ ...input, onText: t => res.write(JSON.stringify({ t }) + '\n') });
      res.end(JSON.stringify({ done: true, reply }) + '\n');
    } catch (err) {
      console.error('Chat error:', err?.message);
      res.end(JSON.stringify({ error: err?.message || 'Chat failed' }) + '\n');
    }
    return;
  }

  try {
    const reply = await chatReply(input);
    return res.status(200).json({ reply });
  } catch (err) {
    console.error('Chat error:', err?.message);
    const status = err instanceof Anthropic.APIError ? 502 : (err?.status || 500);
    return res.status(status).json({ error: err?.message || 'Chat failed' });
  }
}
