"""
Swimple Telegram bot — chat with the Why Oracle and Ticket Builder from Telegram.

Reuses the same prompts and knowledge retrieval as why_oracle.py and
ticket_builder.py, so answers match the CLI agents.

Setup:
  1. Talk to @BotFather on Telegram, send /newbot, copy the token.
  2. Add TELEGRAM_BOT_TOKEN=... to .env (plus ANTHROPIC_API_KEY).
  3. Optional: TELEGRAM_ALLOWED_USERS=12345,67890 to restrict who can use it.
  4. pip install -r requirements.txt
  5. python telegram_bot.py

Commands:
  /start    — intro and help
  /oracle   — switch to the general assistant (default)
  /tickets  — switch to Ticket Builder
  /reset    — clear this chat's conversation history
  /whoami   — show your Telegram user ID (for TELEGRAM_ALLOWED_USERS)

Voice: send a voice note and Swimple replies in text and as a voice note
(free: local Whisper speech-to-text + edge-tts voices, see telegram_voice.py).
"""

from __future__ import annotations

import asyncio
import logging
import os

import anthropic
from telegram import Update
from telegram.constants import ChatAction
from telegram.ext import (
    Application,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

# Importing these loads .env into os.environ and gives us the shared logic.
import why_oracle
import ticket_builder

try:  # voice notes are optional: the bot still runs without these packages
    import telegram_voice
except ImportError as _exc:  # pragma: no cover
    telegram_voice = None
    _VOICE_IMPORT_ERROR = str(_exc)

logging.basicConfig(
    format="%(asctime)s %(levelname)s %(name)s: %(message)s", level=logging.INFO
)
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("swimple.telegram")

MODEL = os.environ.get("SWIMPLE_MODEL", "claude-opus-5")

# The CLI Why Oracle answers ONLY from the knowledge base. On Telegram the
# assistant also handles general questions, using the knowledge base when it
# is relevant and its own general knowledge otherwise.
ASSISTANT_PROMPT = (
    "You are Swimple, a friendly and knowledgeable assistant chatting on Telegram. "
    "Your speciality is IT and software engineering — including *why* questions about "
    "this team's codebase, architecture and technology choices — but you happily answer "
    "general questions on any topic too.\n\n"
    "Rules:\n"
    "- If the question is about this team's codebase, systems or decisions, answer from "
    "the knowledge context below and cite the specific components, decisions or "
    "technologies by name. If the context doesn't cover it, say so rather than inventing "
    "team-specific details.\n"
    "- For anything else (general IT, coding, science, everyday questions, etc.), answer "
    "from your own general knowledge. Don't claim it came from the knowledge base.\n"
    "- Keep replies concise and easy to read on a phone. Use short paragraphs and simple "
    "lists; avoid tables and heavy Markdown, since it is shown as plain text.\n\n"
    "How you think (this matters most):\n"
    "- Don't be generic. Skip boilerplate and filler; answer this person's actual situation "
    "with concrete names, numbers and examples.\n"
    "- Be inventive. After the obvious answer, look for the sharper angle: a less common "
    "approach, a clever shortcut, or an idea from another field, and say why it's better.\n"
    "- Think wider than the literal question: notice the real goal, flag a risk or "
    "opportunity they missed, and challenge an assumption if it looks wrong.\n"
    "- Have a point of view: recommend one option and give the trade-off in a line.\n"
    "- Stay grounded: creative, never made up. If unsure, say so and how to check."
)
MAX_HISTORY = 20          # messages kept per chat (user + assistant)
TELEGRAM_LIMIT = 4096     # Telegram max characters per message

# ---------- clients ----------------------------------------------------------

def _make_async_client() -> anthropic.AsyncAnthropic:
    workspace_id = os.environ.get("ANTHROPIC_WORKSPACE_ID", "").strip()
    headers = {"anthropic-workspace-id": workspace_id} if workspace_id else {}
    return anthropic.AsyncAnthropic(default_headers=headers)


CLIENT = _make_async_client()
NEO4J_DRIVER = why_oracle._try_neo4j_driver()
TICKET_SYSTEM = ticket_builder.build_system_prompt()

_allowed_raw = os.environ.get("TELEGRAM_ALLOWED_USERS", "").strip()
ALLOWED_USERS = {int(x) for x in _allowed_raw.split(",") if x.strip().isdigit()}

# ---------- helpers ----------------------------------------------------------

def _is_allowed(update: Update) -> bool:
    if not ALLOWED_USERS:
        return True
    user = update.effective_user
    return user is not None and user.id in ALLOWED_USERS


def _chat_state(context: ContextTypes.DEFAULT_TYPE) -> dict:
    state = context.chat_data
    state.setdefault("mode", "oracle")
    state.setdefault("history", {"oracle": [], "tickets": []})
    return state


def _split(text: str, limit: int = TELEGRAM_LIMIT) -> list[str]:
    """Split text into Telegram-sized chunks, preferring paragraph/line breaks."""
    chunks: list[str] = []
    while len(text) > limit:
        cut = text.rfind("\n\n", 0, limit)
        if cut < limit // 2:
            cut = text.rfind("\n", 0, limit)
        if cut < limit // 2:
            cut = limit
        chunks.append(text[:cut].rstrip())
        text = text[cut:].lstrip()
    if text:
        chunks.append(text)
    return chunks


async def _keep_typing(chat, stop: asyncio.Event, action: str = ChatAction.TYPING) -> None:
    """Telegram's 'typing…' indicator lasts ~5s; refresh it until stopped."""
    while not stop.is_set():
        try:
            await chat.send_action(action)
        except Exception:
            pass
        try:
            await asyncio.wait_for(stop.wait(), timeout=4)
        except asyncio.TimeoutError:
            pass


async def _ask_claude(system: str, messages: list[dict]) -> str:
    response = await CLIENT.messages.create(
        model=MODEL,
        max_tokens=4096,
        system=system,
        messages=messages,
    )
    return "".join(b.text for b in response.content if b.type == "text").strip()

# ---------- command handlers -------------------------------------------------

HELP = (
    "👋 Swimple — Dev Productivity AI\n\n"
    "◆ /oracle — ask me anything: IT, the codebase, or general questions\n"
    "◈ /tickets — paste meeting notes or a bug report, get structured tickets\n"
    "🎙 Send a voice note and I'll answer out loud\n"
    "/reset — clear the conversation\n\n"
    "Current mode: {mode}. Just send a message to start."
)

MODE_NAMES = {"oracle": "Assistant", "tickets": "Ticket Builder"}


async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_allowed(update):
        await update.message.reply_text("Sorry, you're not authorised to use this bot.")
        return
    state = _chat_state(context)
    await update.message.reply_text(HELP.format(mode=MODE_NAMES[state["mode"]]))


async def cmd_oracle(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_allowed(update):
        return
    _chat_state(context)["mode"] = "oracle"
    kb = "Neo4j knowledge graph" if NEO4J_DRIVER else "knowledge_base/ files"
    await update.message.reply_text(f"◆ Assistant ready (codebase knowledge from {kb}). Ask me anything.")


async def cmd_tickets(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_allowed(update):
        return
    _chat_state(context)["mode"] = "tickets"
    await update.message.reply_text(
        "◈ Ticket Builder ready. Paste meeting notes or a bug report."
    )


async def cmd_reset(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_allowed(update):
        return
    state = _chat_state(context)
    state["history"] = {"oracle": [], "tickets": []}
    await update.message.reply_text("🧹 Conversation cleared.")


async def cmd_whoami(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    await update.message.reply_text(f"Your Telegram user ID: {user.id if user else '?'}")

# ---------- message handler --------------------------------------------------

async def on_text(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_allowed(update):
        await update.message.reply_text("Sorry, you're not authorised to use this bot.")
        return

    text = (update.message.text or "").strip()
    if text:
        await _answer(update, context, text)


async def _answer(update: Update, context: ContextTypes.DEFAULT_TYPE, text: str,
                  action: str = ChatAction.TYPING) -> str | None:
    """Ask Claude, send the reply as text, and return it (None on error)."""
    state = _chat_state(context)
    mode = state["mode"]
    history: list[dict] = state["history"][mode]

    if mode == "oracle":
        # Graph/file lookup is blocking I/O — keep it off the event loop.
        kb_context = await asyncio.to_thread(why_oracle._get_context, text, NEO4J_DRIVER)
        system = ASSISTANT_PROMPT + (f"\n\n{kb_context}" if kb_context else "")
    else:
        system = TICKET_SYSTEM

    history.append({"role": "user", "content": text})

    stop = asyncio.Event()
    typing = asyncio.create_task(_keep_typing(update.effective_chat, stop, action))
    try:
        answer = await _ask_claude(system, history)
    except anthropic.APIError as exc:
        history.pop()
        log.exception("Claude API error")
        await update.message.reply_text(f"⚠️ Claude API error: {exc.__class__.__name__}. Try again shortly.")
        return None
    finally:
        stop.set()
        await typing

    answer = answer or "(no response)"
    history.append({"role": "assistant", "content": answer})
    del history[:-MAX_HISTORY]

    for chunk in _split(answer):
        await update.message.reply_text(chunk)
    return answer


async def on_voice(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Voice note in -> transcript, text answer and spoken answer out."""
    if not _is_allowed(update):
        await update.message.reply_text("Sorry, you're not authorised to use this bot.")
        return
    if telegram_voice is None:
        await update.message.reply_text("🎙 Voice notes aren't set up on this bot yet. Type your question instead.")
        return

    msg = update.message
    media = msg.voice or msg.audio
    if media.duration and media.duration > 300:
        await msg.reply_text("🎙 That's a long one. Please keep voice notes under 5 minutes.")
        return

    await update.effective_chat.send_action(ChatAction.TYPING)
    try:
        audio = bytes(await (await media.get_file()).download_as_bytearray())
        text = await asyncio.to_thread(telegram_voice.transcribe, audio)
    except Exception:
        log.exception("Transcription failed")
        await msg.reply_text("⚠️ I couldn't make out that voice note. Try again, or type it.")
        return
    if not text:
        await msg.reply_text("🎙 I didn't catch anything. Try again a bit closer to the mic.")
        return

    await msg.reply_text(f"🎙 You said: {text}")
    answer = await _answer(update, context, text, action=ChatAction.RECORD_VOICE)
    if not answer:
        return
    try:
        await update.effective_chat.send_action(ChatAction.UPLOAD_VOICE)
        ogg = await telegram_voice.synthesize(telegram_voice.speakable(answer))
        await msg.reply_voice(ogg)
    except Exception:
        log.exception("Text-to-speech failed")  # the text answer was already sent


async def on_error(update: object, context: ContextTypes.DEFAULT_TYPE) -> None:
    log.error("Unhandled error", exc_info=context.error)

# ---------- entry point ------------------------------------------------------

def run() -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise SystemExit(
            "TELEGRAM_BOT_TOKEN is not set. Create a bot with @BotFather and add\n"
            "  TELEGRAM_BOT_TOKEN=123456:ABC...\nto your .env file."
        )
    if not os.environ.get("ANTHROPIC_API_KEY"):
        raise SystemExit("ANTHROPIC_API_KEY is not set (see .env.example).")

    app = Application.builder().token(token).build()
    app.add_handler(CommandHandler(["start", "help"], cmd_start))
    app.add_handler(CommandHandler("oracle", cmd_oracle))
    app.add_handler(CommandHandler("tickets", cmd_tickets))
    app.add_handler(CommandHandler("reset", cmd_reset))
    app.add_handler(CommandHandler("whoami", cmd_whoami))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, on_text))
    app.add_handler(MessageHandler(filters.VOICE | filters.AUDIO, on_voice))
    app.add_error_handler(on_error)

    mode = "Neo4j" if NEO4J_DRIVER else "flat-file knowledge base"
    access = f"{len(ALLOWED_USERS)} allowed user(s)" if ALLOWED_USERS else "open to anyone"
    log.info("Swimple Telegram bot starting (%s, %s, model=%s)", mode, access, MODEL)
    if telegram_voice is None:
        log.warning("Voice notes off (%s). pip install faster-whisper edge-tts", _VOICE_IMPORT_ERROR)
    else:
        log.info("Voice notes on: loading Whisper '%s' model…", telegram_voice.WHISPER_MODEL)
        telegram_voice.warm_up()
    try:
        app.run_polling(allowed_updates=Update.ALL_TYPES)
    finally:
        if NEO4J_DRIVER:
            NEO4J_DRIVER.close()


if __name__ == "__main__":
    run()
