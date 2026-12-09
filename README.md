# Swimple — Dev Productivity AI Agent Suite

> Ask your codebase *why*. Convert chaos into tickets. Use your voice.

Swimple is a suite of three AI agents built on the Claude API and a Neo4j knowledge graph. It turns tribal engineering knowledge into instant answers, converts messy meeting notes into structured tickets, and lets you speak your questions out loud.

---

## Agents

### ◆ Why Oracle
Ask *why* anything in the codebase is built the way it is. The Oracle queries a Neo4j knowledge graph populated from your architecture docs, ADRs, and design decisions — then answers with grounded citations, not hallucinations.

### ◈ Ticket Builder
Paste standup notes, a bug report, or a feature request. Get back properly structured tickets — one per work item — with severity, acceptance criteria, component owner, and flagged assumptions.

### 🎙 Voice Oracle
The same Why Oracle, hands-free. Speak your question, hear the answer. Uses browser Web Speech API (Chrome/Edge) for input and your OS voice for playback.

### 💬 Telegram Bot
Use the Why Oracle and Ticket Builder from any Telegram chat. See [Telegram Bot](#telegram-bot) below.

---

## Tech Stack

| Layer | Choice | Why |
|---|---|---|
| AI | Claude Opus 5 (Anthropic) | Streaming, grounded responses |
| Knowledge graph | Neo4j AuraDB | Relationship-first codebase queries |
| Voice STT | Web Speech API / SpeechRecognition | Zero API cost |
| Voice TTS | Web Speech Synthesis / pyttsx3 | Offline, no API key |
| UI | Vanilla HTML/CSS/JS | Zero build step, ships anywhere |

---

## Project Structure

```
swimpleAi/
├── main.py                  # Agent launcher menu
├── why_oracle.py            # Text-mode Why Oracle
├── ticket_builder.py        # Ticket Builder agent
├── voice_oracle.py          # Voice-enabled Oracle
├── telegram_bot.py          # Telegram bot front-end
├── api/chat.js · api/voice.js  # Web chat + Twilio phone-call endpoints (Vercel)
├── lib/chat.js              # Shared Claude chat logic
├── graph/
│   ├── ingest.py            # Claude extracts entities → Neo4j
│   └── query.py             # Cypher context retrieval
├── knowledge_base/          # Drop your docs here (markdown, txt)
├── templates/               # Ticket template + severity rubric
├── docker-compose.yml       # Local Neo4j 5.24
├── requirements.txt
└── .env.example             # Credential template
```

---

## Quick Start

### 1. Clone & install

```bash
git clone https://github.com/Thobane-Sithole/swimpleAi.git
cd swimpleAi
pip install -r requirements.txt
```

### 2. Set up credentials

```bash
cp .env.example .env
# Edit .env and fill in:
#   ANTHROPIC_API_KEY    — console.anthropic.com
#   ANTHROPIC_WORKSPACE_ID (if using a workspace key)
#   NEO4J_URI / NEO4J_USERNAME / NEO4J_PASSWORD
#   NEO4J_DATABASE       — AuraDB instance name
```

### 3. Start Neo4j (choose one)

**Local Docker:**
```bash
docker-compose up -d
```

**Cloud:** Use [Neo4j AuraDB](https://console.neo4j.io) free tier — copy the connection details into `.env`.

### 4. Ingest your knowledge base

Drop your architecture docs, ADRs, and design decision records into `knowledge_base/`, then:

```bash
python -m graph.ingest
```

Claude reads every file, extracts components / technologies / decisions as a graph, and loads them into Neo4j.

### 5. Run

```bash
python main.py
```

Pick an agent from the menu:

```
  1. Why Oracle (text)
  2. Ticket Builder
  3. Voice Oracle
```

---

## Web UI

The web interface (agent switcher, document upload, voice mode) is answered by Claude through `/api/chat`: general questions, codebase "why" questions from `knowledge_base/`, uploaded documents, and live information (weather, news) via web search. Without an API key it falls back to built-in canned replies.

**Run locally:**
```bash
npm install
npm start          # http://localhost:8080 — reads ANTHROPIC_API_KEY (and optional GROQ_API_KEY) from .env
```

**Deploy to Vercel:** set `ANTHROPIC_API_KEY` (and `GROQ_API_KEY` for the Orpheus voice) under *Project → Settings → Environment Variables*, then redeploy. On Vercel, "my location" questions use the visitor's approximate location from Vercel's IP geolocation.

---

## Telegram Bot

1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token it gives you.
2. Add it to `.env`:
   ```
   TELEGRAM_BOT_TOKEN=123456:ABC...
   TELEGRAM_ALLOWED_USERS=        # optional, e.g. 12345678,87654321
   ```
3. Install and run:
   ```bash
   pip install -r requirements.txt
   python telegram_bot.py
   ```
4. Open your bot in Telegram and send `/start`.

| Command | What it does |
|---|---|
| `/oracle` | Assistant mode (default) — general questions on any topic, plus why-questions about the codebase |
| `/tickets` | Ticket Builder mode — paste notes or a bug report |
| `/reset` | Clear this chat's history |
| `/whoami` | Show your Telegram user ID (for `TELEGRAM_ALLOWED_USERS`) |

**Voice notes:** send the bot a voice note and it replies with the transcript, a text answer and a spoken voice note. It's free: speech-to-text runs locally with faster-whisper (the model downloads once, about 150 MB) and replies are spoken with edge-tts. Optional `.env` settings: `SWIMPLE_WHISPER_MODEL` (`tiny`/`base`/`small`), `SWIMPLE_WHISPER_LANGUAGE` (default `en`, or `auto`), `SWIMPLE_TTS_VOICE` (any `edge-tts --list-voices` name).

The bot uses long polling, so it runs anywhere with outbound internet — no public URL or webhook needed. It keeps running only while the process is up; for 24/7 use, run it on a server or VM. Set `TELEGRAM_ALLOWED_USERS` so strangers can't spend your Anthropic credits.

---

## Phone Calls (Twilio)

Call a real phone number and talk to Swimple live. It answers general questions, codebase questions, and live info such as the weather, in short spoken replies. Say "bye" to hang up.

1. Create a [Twilio](https://www.twilio.com) account and buy a phone number with **Voice** capability.
2. In Twilio: **Phone Numbers → Manage → Active numbers →** your number **→ Voice Configuration**. Set "A call comes in" to **Webhook**, `https://swimple-sable.vercel.app/api/voice`, **HTTP POST**. Save.
3. In Vercel, add these environment variables, then redeploy:
   | Variable | Value |
   |---|---|
   | `TWILIO_AUTH_TOKEN` | From the Twilio Console home page (Account Info). **Required:** requests without a valid Twilio signature are rejected. |
   | `SWIMPLE_ALLOWED_CALLERS` | Your mobile number in international format, e.g. `+27821234567` (comma-separate several). Anyone else hears "this line is private". |
   | `SWIMPLE_CALL_VOICE` | Optional. A Twilio `<Say>` voice; default `Polly.Joanna-Neural`. |
4. Call the number.

**"Call me" from the website:** tap the call button on the site, enter your number, and Swimple rings your phone through Twilio. This needs two more Vercel variables:

| Variable | Value |
|---|---|
| `TWILIO_ACCOUNT_SID` | Account SID from the Twilio Console home page |
| `TWILIO_PHONE_NUMBER` | Your Twilio number, e.g. `+17372508034` |

The button only rings numbers listed in `SWIMPLE_ALLOWED_CALLERS`; on a Twilio trial they must also be verified in Twilio. "Talk in the browser instead" keeps the old in-page voice mode.

Each answer is a separate Claude request, and Twilio charges per minute, so keep `SWIMPLE_ALLOWED_CALLERS` set.

---

## Knowledge Graph Schema

```
(Document)-[:DESCRIBES]->(Component)
(Document)-[:RECORDS]->(Decision)
(Document)-[:MENTIONS]->(Technology)
(Decision)-[:CHOOSES]->(Technology)
(Decision)-[:REJECTS]->(Technology)
(Decision)-[:EXPLAINS]->(Component)
(Component)-[:DEPENDS_ON]->(Component)
(Component)-[:USES]->(Technology)
```

---

## Environment Variables

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key (CLI agents, Telegram bot, web chat) |
| `GROQ_API_KEY` | Optional: Groq key for the web UI's Orpheus voice |
| `SWIMPLE_MODEL` | Optional: override the Claude model |
| `TWILIO_AUTH_TOKEN` | Twilio auth token for phone calls (`/api/voice`) |
| `SWIMPLE_ALLOWED_CALLERS` | Phone numbers allowed to call Swimple (and that the website's Call me button may ring), e.g. `+27821234567` |
| `TWILIO_ACCOUNT_SID` / `TWILIO_PHONE_NUMBER` | For the website's Call me button (`/api/call`) |
| `ANTHROPIC_WORKSPACE_ID` | Workspace ID (org keys only) |
| `NEO4J_URI` | Bolt or `neo4j+s://` URI |
| `NEO4J_USERNAME` | Database username |
| `NEO4J_PASSWORD` | Database password |
| `NEO4J_DATABASE` | Database name (AuraDB) |
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| `TELEGRAM_ALLOWED_USERS` | Optional comma-separated Telegram user IDs allowed to use the bot |

---

## License

MIT
