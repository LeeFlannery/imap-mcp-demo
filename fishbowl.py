"""The page's view into the mail server, from two sides.

`mailbox()` reads the mail server's own files, without imap-mcp or IMAP.
`install()` records the IMAP conversation between imap-mcp and the mail server
while a request is being recorded. Each visitor sees only their own requests,
because a search may hold something private.
"""

from __future__ import annotations

import email
import email.policy
import imaplib
import os
import re
import time
from collections import OrderedDict
from contextlib import suppress
from contextvars import ContextVar
from email.utils import parsedate_to_datetime
from pathlib import Path

import imap_tools
from imap_mcp import accounts, imap

MAIL = Path(__file__).parent / "run" / "mail"

MAX_LINES = 2000  # per recording
MAX_WIDTH = 140  # characters per line
MAX_BODY_LINES = 8  # shown of each block of message data
MAX_RECORDINGS = 100
_ID = re.compile(r"[0-9a-f]{32}")


class Recording:
    """The lines of one request's conversation: who spoke ("C" for imap-mcp,
    "S" for the mail server, "!" for a note by this demo), when, and what."""

    def __init__(self) -> None:
        self.start = time.perf_counter()
        self.lines: list[dict] = []

    def add(self, who: str, text: str) -> None:
        if len(self.lines) > MAX_LINES:
            return
        if len(self.lines) == MAX_LINES:
            who, text = "!", "The rest is not shown here."
        # The password is the one thing hidden, wherever it would appear.
        password = os.environ.get("DEMO_IMAP_PASSWORD")
        if password:
            text = text.replace(password, "[hidden]")
        if len(text) > MAX_WIDTH:
            text = f"{text[:MAX_WIDTH]}…"
        ms = round((time.perf_counter() - self.start) * 1000)
        self.lines.append({"who": who, "ms": ms, "text": text})

    def add_bytes(self, who: str, data: bytes) -> None:
        self.add(who, data.decode("utf-8", "replace").rstrip("\r\n"))

    def add_body(self, data: bytes) -> None:
        lines = data.decode("utf-8", "replace").splitlines()
        for line in lines[:MAX_BODY_LINES]:
            self.add("S", line)
        if len(lines) > MAX_BODY_LINES:
            self.add("!", f"{len(lines) - MAX_BODY_LINES} more lines of this message")


# Tools run in worker threads, which get a copy of the request's context.
_current: ContextVar[Recording | None] = ContextVar("recording", default=None)
_recordings: OrderedDict[str, Recording] = OrderedDict()


def record(recording_id: str) -> None:
    """Record this request's conversation under an id the visitor's page made
    up. Knowing the id is what lets the page read it back."""
    if not _ID.fullmatch(recording_id) or recording_id in _recordings:
        return
    _recordings[recording_id] = recording = Recording()
    _current.set(recording)
    while len(_recordings) > MAX_RECORDINGS:
        _recordings.popitem(last=False)


def note(text: str, focus: bool = False) -> None:
    """Add a comment to this request's conversation. The page scrolls to one
    with `focus`."""
    if recording := _current.get():
        recording.add("!", text)
        if focus:
            recording.lines[-1]["focus"] = True


def conversation(recording_id: str) -> list[dict] | None:
    """A recording's lines, or None if there is none. Each can be read once."""
    recording = _recordings.pop(recording_id, None)
    return recording.lines if recording else None


class _RecordedClient(imaplib.IMAP4_SSL):
    """imaplib's client, copying each line it sends and receives."""

    def send(self, data):
        if recording := _current.get():
            recording.add_bytes("C", bytes(data))
        super().send(data)

    def readline(self):
        line = super().readline()
        if line and (recording := _current.get()):
            recording.add_bytes("S", line)
        return line

    def read(self, size):
        data = super().read(size)
        if recording := _current.get():
            recording.add_body(data)
        return data


class _RecordedMailBox(imap_tools.MailBox):
    def _get_mailbox_client(self) -> imaplib.IMAP4:
        recording = _current.get()
        if recording:
            recording.add("!", f"Connecting to {self._host}:{self._port} over TLS")
        try:
            return _RecordedClient(
                self._host, self._port, ssl_context=self._ssl_context, timeout=self._timeout
            )
        except OSError as e:
            if recording:
                recording.add("!", f"{type(e).__name__}: {e}")
            raise


def install() -> None:
    """Have imap-mcp open its connections through the recording client."""
    imap.MailBox = _RecordedMailBox


def _message(path: Path, root: Path) -> dict:
    msg = email.message_from_bytes(path.read_bytes(), policy=email.policy.default)
    # A Maildir file name ends in the message's flags: S is seen, T is deleted.
    flags = path.name.rpartition(":2,")[2]
    return {
        "subject": str(msg["Subject"]),
        "from": msg["From"].addresses[0].display_name,
        "date": parsedate_to_datetime(msg["Date"]).isoformat(),
        "unread": "S" not in flags,
        "deleted": "T" in flags,
        "file": str(path.relative_to(root)),
    }


def mailbox() -> list[dict]:
    """Every message of the accounts that work, newest first in each folder."""
    out = []
    for account in accounts.enabled_accounts():
        name, _, domain = account.email.partition("@")
        root = MAIL / domain / name
        if not root.is_dir():  # the account that is down on purpose
            continue
        folders = []
        # A Maildir keeps INBOX at the top and other folders as ".Name".
        for folder in [root, *sorted(p for p in root.glob(".*") if (p / "cur").is_dir())]:
            messages = []
            for path in [*folder.glob("cur/*"), *folder.glob("new/*")]:
                with suppress(FileNotFoundError):  # renamed while we looked
                    messages.append(_message(path, root))
            messages.sort(key=lambda m: m["date"], reverse=True)
            folders.append(
                {"name": folder.name[1:] if folder != root else "INBOX", "messages": messages}
            )
        out.append({"account": account.key, "email": account.email, "folders": folders})
    return out
