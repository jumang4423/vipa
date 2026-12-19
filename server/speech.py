"""Shared Groq recognition for voice messages and editable photo captions."""

import re

import httpx
from fastapi import HTTPException

import store as s


def speech_options():
    options = dict(
        model="whisper-large-v3-turbo", temperature="0", response_format="verbose_json"
    )
    language = s.conf().get("language")
    if language and language != "auto":
        options["language"] = language
    else:
        # Alternate languages in the context so Whisper keeps code switches.
        options["prompt"] = (
            "こんにちは。 Hello, how are you? 今日はどうですか？ See you tomorrow."
        )
    return options


async def recognize(audio):
    if len(audio) < 1200:
        raise HTTPException(400)
    async with httpx.AsyncClient(timeout=90) as client:
        try:
            r = await client.post(
                "https://api.groq.com/openai/v1/audio/transcriptions",
                headers={"Authorization": "Bearer " + s.conf()["GROQ_API_KEY"]},
                data=speech_options(),
                files={"file": ("rec.m4a", audio, "audio/mp4")},
            )
            data = r.raise_for_status().json()
        except Exception:
            raise HTTPException(502, "transcription failed")
    text = data.get("text", "").strip()
    if (
        not text
        or re.fullmatch(r"[\W_]+|ご視聴ありがとうございました。?", text)
        or (
            data.get("segments")
            and all(x.get("no_speech_prob", 0) > 0.75 for x in data["segments"])
        )
    ):
        raise HTTPException(422, "unclear")
    return text
