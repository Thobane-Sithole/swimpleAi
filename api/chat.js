import Anthropic from '@anthropic-ai/sdk';
import { chatReply, locationFromHeaders } from '../lib/chat.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const { messages, agent, doc, channel } = req.body ?? {};
  try {
    const reply = await chatReply({ messages, agent, doc, channel: channel === 'voice' ? 'voice' : 'web', location: locationFromHeaders(req.headers) });
    return res.status(200).json({ reply });
  } catch (err) {
    console.error('Chat error:', err?.message);
    const status = err instanceof Anthropic.APIError ? 502 : (err?.status || 500);
    return res.status(status).json({ error: err?.message || 'Chat failed' });
  }
}
