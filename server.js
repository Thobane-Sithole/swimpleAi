import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Groq from 'groq-sdk';
import { chatReply } from './lib/chat.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;

// Read GROQ_API_KEY from .env if not already in environment
try {
  const env = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of env.split('\n')) {
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && !process.env[key]) process.env[key] = val;
  }
} catch {}

if (!process.env.GROQ_API_KEY) {
  console.warn('! GROQ_API_KEY not found: voice will fall back to the browser voice.');
}
if (!process.env.ANTHROPIC_API_KEY) {
  console.warn('! ANTHROPIC_API_KEY not found: chat will use the built-in canned replies.');
}

const groq = process.env.GROQ_API_KEY ? new Groq({ apiKey: process.env.GROQ_API_KEY }) : null;

const MIME = {
  html: 'text/html; charset=utf-8',
  js: 'application/javascript',
  css: 'text/css',
  json: 'application/json',
  glb: 'model/gltf-binary',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  woff2: 'font/woff2',
  woff: 'font/woff',
};

http.createServer(async (req, res) => {
  // ── POST /api/chat ── Claude chat (same logic as the Vercel function)
  if (req.method === 'POST' && req.url === '/api/chat') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { messages, agent, doc, channel, stream } = JSON.parse(body || '{}');
        const input = { messages, agent, doc, channel: channel === 'voice' ? 'voice' : 'web' };
        if (stream) {   // NDJSON, same as api/chat.js
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
          try {
            const reply = await chatReply({ ...input, onText: t => res.write(JSON.stringify({ t }) + '\n') });
            res.end(JSON.stringify({ done: true, reply }) + '\n');
          } catch (e) {
            console.error('Chat error:', e.message);
            res.end(JSON.stringify({ error: e.message }) + '\n');
          }
          return;
        }
        const reply = await chatReply(input);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ reply }));
      } catch (e) {
        console.error('Chat error:', e.message);
        res.writeHead(e.status || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // ── POST /api/tts ── Groq Orpheus TTS
  if (req.method === 'POST' && req.url === '/api/tts') {
    if (!groq) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'GROQ_API_KEY not set' }));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { text = '', voice = 'autumn' } = JSON.parse(body || '{}');
        const clean = text
          .replace(/\*\*(.+?)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/[📎◆◈🚀🐛👋🙌→•]/g, '')
          .replace(/<br>/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim()
          .slice(0, 800);

        console.log(`🎙  TTS [${voice}]: "${clean.slice(0, 60)}…"`);

        const response = await groq.audio.speech.create({
          model: 'canopylabs/orpheus-v1-english',
          voice,
          response_format: 'wav',
          input: clean,
        });

        const buffer = Buffer.from(await response.arrayBuffer());
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' });
        res.end(buffer);
      } catch (e) {
        console.error('TTS error:', e.message);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // ── Static files ──
  const urlPath = req.url.split('?')[0];
  const filePath = path.join(__dirname, urlPath === '/' ? 'index.html' : urlPath);

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(filePath).slice(1).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => {
  console.log(`\n✦ Swimple running at http://localhost:${PORT}`);
  console.log(`  Chat: ${process.env.ANTHROPIC_API_KEY ? 'Claude' : 'canned replies (no ANTHROPIC_API_KEY)'} · Voice: ${groq ? 'Groq Orpheus' : 'browser'}\n`);
});
