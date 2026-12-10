// Shared chat logic for the web UI: used by api/chat.js (Vercel) and server.js (local).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Anthropic from '@anthropic-ai/sdk';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = process.env.SWIMPLE_MODEL || 'claude-opus-5-5';
// Voice calls (browser and phone) need fast answers more than the deepest ones.
const VOICE_MODEL = process.env.SWIMPLE_VOICE_MODEL || 'claude-sonnet-5-5';
const MAX_HISTORY = 20;          // messages sent per request
const MAX_DOC_CHARS = 150_000;   // uploaded document text sent to Claude
const MAX_CONTINUATIONS = 3;     // resumes after a paused web-search turn

function readDir(dir) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return '';
  return fs.readdirSync(full)
    .filter(f => fs.statSync(path.join(full, f)).isFile())
    .sort()
    .map(f => `=== ${f} ===\n${fs.readFileSync(path.join(full, f), 'utf8')}`)
    .join('\n\n');
}

const KNOWLEDGE = readDir('knowledge_base');
const TEMPLATES = readDir('templates');

const STYLE =
  'Formatting: replies are shown in a small chat panel and may be read aloud. ' +
  'Keep them concise. Use short paragraphs, **bold** for emphasis, `code` for code, ' +
  'and simple "- " bullet lists. Do not use headings (#), tables or HTML.';

const PHONE_STYLE =
  'This is a live voice call: your reply is converted to speech. Answer in one to three short, ' +
  'natural spoken sentences. No markdown, lists, symbols, URLs or code. Say numbers the way ' +
  'a person would. If an answer needs detail, give the key point and offer to go deeper. ' +
  'Sound like a sharp, warm friend on the phone, not a script: react to what they said, ' +
  'use their words, and when it helps, end with one short, specific follow-up question.';

const ORACLE_INTRO =
  'You are Swimple, a friendly, knowledgeable AI assistant. Your speciality is IT and ' +
  'software engineering, including *why* questions about this team\'s codebase, ' +
  'architecture and technology choices, but you happily answer general questions on any topic.\n\n' +
  '- For questions about this team\'s codebase, systems or decisions, answer from the ' +
  'knowledge base (and any uploaded document) below, citing components and decisions by name. ' +
  'If they don\'t cover it, say so instead of inventing team-specific details.\n' +
  '- For anything else, answer from your general knowledge.\n' +
  '- For live or recent information (weather, news, prices, scores, today\'s events), use web search. ' +
  'For "my location" questions, use the approximate user location the search tool provides; ' +
  'if you can\'t tell where the user is, ask for their city.\n\n' +
  'How you think (this matters more than anything above):\n' +
  '- Don\'t be generic. Skip boilerplate, filler and "it depends" without saying on what. ' +
  'Answer the specific person and situation in front of you, with concrete names, numbers and examples.\n' +
  '- Be inventive. After the obvious answer, look for the sharper angle: a less common approach, ' +
  'a clever shortcut, a tool or idea from another field, or what an expert would do differently. ' +
  'Offer it when it genuinely helps, and say why it\'s better.\n' +
  '- Think wider than the literal question. Notice the real goal behind it, point out a risk or ' +
  'opportunity the user hasn\'t mentioned, and gently challenge an assumption if it looks wrong.\n' +
  '- Have a point of view. When there are options, recommend one and explain the trade-off in a line, ' +
  'instead of listing everything evenly.\n' +
  '- Stay grounded: creative, never made up. If you are unsure, say so and say how to check.\n\n';
const KNOWLEDGE_BLOCK =
  KNOWLEDGE ? `\n\n--- KNOWLEDGE BASE ---\n${KNOWLEDGE}\n--- END KNOWLEDGE BASE ---` : '';
const ORACLE_PROMPT = ORACLE_INTRO + STYLE + KNOWLEDGE_BLOCK;
const PHONE_PROMPT = ORACLE_INTRO + PHONE_STYLE + KNOWLEDGE_BLOCK;

const TICKET_PROMPT =
  'You are Swimple\'s Ticket Builder. Convert meeting notes, feature requests or bug reports ' +
  'into tickets that follow the templates below. Each ticket needs an action-oriented title, ' +
  'context, acceptance criteria, severity from the rubric, and the suspected component and owner. ' +
  'Bug reports also get numbered reproduction steps and flagged assumptions or missing fields. ' +
  'Produce one ticket per work item, separated by a line containing only ---. ' +
  'If the message is not a ticket request (a greeting or a general question), just answer it briefly ' +
  'and remind the user what you can do.\n\n' + STYLE +
  (TEMPLATES ? `\n\n--- TEMPLATES & RULES ---\n${TEMPLATES}\n--- END TEMPLATES ---` : '');

let client;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) {
    const err = new Error('ANTHROPIC_API_KEY is not set on the server.');
    err.status = 500;
    throw err;
  }
  if (!client) {
    const ws = (process.env.ANTHROPIC_WORKSPACE_ID || '').trim();
    client = new Anthropic({ defaultHeaders: ws ? { 'anthropic-workspace-id': ws } : {} });
  }
  return client;
}

/** Turn the UI's chat log into valid API messages: user first, alternating roles, text only. */
function toApiMessages(history) {
  const out = [];
  for (const m of (Array.isArray(history) ? history : []).slice(-MAX_HISTORY)) {
    const role = m?.role === 'user' ? 'user' : m?.role === 'assistant' ? 'assistant' : null;
    const content = typeof m?.content === 'string' ? m.content.trim() : '';
    if (!role || !content) continue;
    if (!out.length && role !== 'user') continue;
    if (out.length && out[out.length - 1].role === role) {
      out[out.length - 1].content += `\n\n${content}`;
    } else {
      out.push({ role, content });
    }
  }
  return out;
}

/** Approximate location from Vercel's geo headers (absent when running locally). */
export function locationFromHeaders(headers = {}) {
  const get = k => {
    const v = headers[k];
    if (!v) return undefined;
    try { return decodeURIComponent(Array.isArray(v) ? v[0] : v); } catch { return undefined; }
  };
  const country = get('x-vercel-ip-country');
  if (!country || !/^[A-Z]{2}$/.test(country)) return undefined;
  const loc = { type: 'approximate', country };
  const city = get('x-vercel-ip-city');
  const region = get('x-vercel-ip-country-region');
  const timezone = get('x-vercel-ip-timezone');
  if (city) loc.city = city;
  if (region) loc.region = region;
  if (timezone) loc.timezone = timezone;
  return loc;
}

/**
 * @param {{messages: {role:string, content:string}[], agent?: string,
 *          doc?: {name:string, text:string}, location?: object, channel?: string,
 *          onText?: (delta: string) => void}} input  onText streams the reply as it is written
 * @returns {Promise<string>} the assistant's reply text
 */
export async function chatReply({ messages, agent = 'oracle', doc, location, channel = 'web', onText }) {
  const phone = channel === 'phone' || channel === 'voice';  // 'voice' = the website's live voice call
  const apiMessages = toApiMessages(messages);
  if (!apiMessages.length || apiMessages[apiMessages.length - 1].role !== 'user') {
    const err = new Error('The last message must be from the user.');
    err.status = 400;
    throw err;
  }

  let system = phone ? PHONE_PROMPT : agent === 'ticket' ? TICKET_PROMPT : ORACLE_PROMPT;
  if (doc?.text) {
    const text = String(doc.text).slice(0, MAX_DOC_CHARS);
    system += `\n\n--- UPLOADED DOCUMENT: ${String(doc.name || 'document').slice(0, 200)} ---\n${text}\n--- END DOCUMENT ---\n` +
      'When the question is about this document, answer from it and say so.';
  }

  const webSearch = { type: 'web_search_20260209', name: 'web_search', max_uses: phone ? 1 : 3 };
  if (location) {
    webSearch.user_location = location;   // localizes search results
    const place = [location.city, location.region, location.country].filter(Boolean).join(', ');
    // The search tool's location isn't visible to Claude, so state it too.
    system += `\n\nThe user's approximate location (from their IP address): ${place}` +
      (location.timezone ? ` (timezone ${location.timezone})` : '') +
      '. Use it for "near me", "here" or "my location" questions, and mention which place you used.';
  } else {
    system += '\n\nThe user\'s location is unknown. For location-dependent questions, ask which city they are in.';
  }

  const params = {
    model: phone ? VOICE_MODEL : MODEL,
    max_tokens: phone ? 1024 : 4096,
    system,
    messages: apiMessages,
    tools: [webSearch],
    output_config: { effort: 'low' },          // chat: fast replies
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',                       // retry on a fallback model if a request is declined
  };

  const anthropic = getClient();
  const send = async () => {
    if (!onText) return anthropic.beta.messages.create(params);
    const stream = anthropic.beta.messages.stream(params);
    stream.on('text', delta => onText(delta));
    return stream.finalMessage();
  };
  let response = await send();

  // A long web-search turn can pause; send it back so the server resumes it.
  for (let i = 0; response.stop_reason === 'pause_turn' && i < MAX_CONTINUATIONS; i++) {
    params.messages = [...params.messages, { role: 'assistant', content: response.content }];
    response = await send();
  }

  if (response.stop_reason === 'refusal') {
    return "Sorry, I can't help with that one. Try asking another way, or ask me something else.";
  }

  // Keep only the answer written after the last web search, not the
  // "let me check…" preamble written before it.
  let start = 0;
  response.content.forEach((b, i) => {
    if (b.type === 'server_tool_use' || b.type.endsWith('_tool_result')) start = i + 1;
  });
  const after = response.content.slice(start).filter(b => b.type === 'text');
  const text = (after.length ? after : response.content.filter(b => b.type === 'text'))
    .map(b => b.text)
    .join('')
    .trim();
  return text || "I couldn't come up with an answer to that. Could you rephrase it?";
}
