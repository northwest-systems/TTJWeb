"""Opt-in Carbonyl input for a Linux terminal, using Chromium's DevTools pipe."""

import codecs
import errno
import json
import os
import re
import selectors
import signal
import struct
import sys
import time
from contextlib import ExitStack, suppress
from tempfile import TemporaryDirectory

PASTE_START = b"\x1b[200~"
PASTE_END = b"\x1b[201~"
CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
NAVIGATION = {
    b"\x1b[A": "ArrowUp", b"\x1b[B": "ArrowDown", b"\x1b[C": "ArrowRight", b"\x1b[D": "ArrowLeft",
    b"\x1b[H": "Home", b"\x1b[F": "End", b"\x1b[Z": "ShiftTab",
    b"\x1b[3~": "Delete", b"\x1b[5~": "PageUp", b"\x1b[6~": "PageDown",
}
KEYS = {
    "Tab": ("Tab", "Tab", 9), "ShiftTab": ("Tab", "Tab", 9),
    "Enter": ("Enter", "Enter", 13), "Escape": ("Escape", "Escape", 27),
    "ArrowLeft": ("ArrowLeft", "ArrowLeft", 37), "ArrowUp": ("ArrowUp", "ArrowUp", 38),
    "ArrowRight": ("ArrowRight", "ArrowRight", 39), "ArrowDown": ("ArrowDown", "ArrowDown", 40),
    "Backspace": ("Backspace", "Backspace", 8), "Delete": ("Delete", "Delete", 46),
    "Home": ("Home", "Home", 36), "End": ("End", "End", 35),
    "PageUp": ("PageUp", "PageUp", 33), "PageDown": ("PageDown", "PageDown", 34),
    "Space": (" ", "Space", 32),
}
CONTROLS = {
    8: "Backspace", 9: "Tab", 10: "Enter", 13: "Enter", 27: "Escape", 127: "Backspace",
}


class TerminalKeys:
    def __init__(self):
        self.pending = b""
        self.pasting = False
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")

    def feed(self, data=b"", *, escape_expired=False):
        self.pending += data
        while self.pending:
            if self.pasting:
                end = self.pending.find(PASTE_END)
                if end < 0:
                    return
                text = self.pending[:end].decode(errors="replace")
                self.pending = self.pending[end + len(PASTE_END):]
                self.pasting = False
                yield "text", text
                continue
            if self.pending.startswith(PASTE_START):
                self.pending = self.pending[len(PASTE_START):]
                self.pasting = True
                continue
            first = self.pending[0]
            if first == 27:
                sequence = CSI.match(self.pending)
                if sequence:
                    value = sequence.group()
                    if value == b"\x1b[M":
                        if len(self.pending) < 6:
                            return
                        value = self.pending[:6]
                    self.pending = self.pending[len(value):]
                    if value.startswith(b"\x1b[<") or value.startswith(b"\x1b[M"):
                        yield "mouse", value
                    elif value in NAVIGATION:
                        yield "key", NAVIGATION[value]
                    continue
                if self.pending.startswith(b"\x1bO") and len(self.pending) >= 3:
                    value = NAVIGATION.get(b"\x1b[" + self.pending[2:3])
                    self.pending = self.pending[3:]
                    if value:
                        yield "key", value
                    continue
                if not escape_expired:
                    return
            if first < 32 or first == 127:
                self.pending = self.pending[1:]
                if first == 3:
                    yield "quit", None
                elif first in CONTROLS:
                    yield "key", CONTROLS[first]
                continue
            control = re.search(rb"[\x00-\x1f\x7f]", self.pending)
            end = control.start() if control else len(self.pending)
            text = self.decoder.decode(self.pending[:end])
            self.pending = self.pending[end:]
            if text:
                yield ("key", "Space") if text == " " else ("text", text)


def write_all(fd, data):
    data = memoryview(data)
    while data:
        data = data[os.write(fd, data):]


class DevToolsInput:
    def __init__(self, command_fd):
        self.command_fd = command_fd
        self.next_id = 0
        self.buffer = b""
        self.attachment = None
        self.session = None
        self.waiting = []
        self.send("Target.setDiscoverTargets", {"discover": True})

    def send(self, method, params, *, page=False):
        self.next_id += 1
        message = {"id": self.next_id, "method": method, "params": params}
        if page:
            message["sessionId"] = self.session
        write_all(self.command_fd, json.dumps(message).encode() + b"\0")
        return self.next_id

    def receive(self, data, display=None):
        self.buffer += data
        while b"\0" in self.buffer:
            frame, self.buffer = self.buffer.split(b"\0", 1)
            message = json.loads(frame)
            if message.get("method") == "Target.targetCreated" and self.attachment is None:
                target = message["params"]["targetInfo"]
                if target["type"] == "page":
                    self.attachment = self.send("Target.attachToTarget", {
                        "targetId": target["targetId"], "flatten": True,
                    })
            elif self.attachment is not None and message.get("id") == self.attachment:
                if "result" not in message:
                    raise RuntimeError("Chromium のページに入力を接続できませんでした。")
                self.session = message["result"]["sessionId"]
                for kind, value in self.waiting:
                    self.input(kind, value)
                self.waiting.clear()
            if display:
                display.receive(message)

    def input(self, kind, value):
        if self.session is None:
            self.waiting.append((kind, value))
        elif kind == "text":
            self.send("Input.insertText", {"text": value}, page=True)
        else:
            key, code, virtual_key = KEYS[value]
            event = {
                "key": key, "code": code, "windowsVirtualKeyCode": virtual_key,
                "modifiers": 8 if value == "ShiftTab" else 0,
            }
            text = {"Space": " ", "Enter": "\r"}.get(value)
            down = dict(event, type="keyDown", text=text) if text else dict(event, type="rawKeyDown")
            self.send("Input.dispatchKeyEvent", down, page=True)
            self.send("Input.dispatchKeyEvent", dict(event, type="keyUp"), page=True)


def stop_browser(pid):
    with suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGTERM)
    for _ in range(20):
        if os.waitpid(pid, os.WNOHANG)[0]:
            return
        time.sleep(0.05)
    with suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)
    os.waitpid(pid, 0)


def run(browser, url, *, pixels=False):
    import fcntl
    import termios
    import tty

    stdin = sys.stdin.fileno()
    stdout = sys.stdout.fileno()
    if not os.isatty(stdin) or not os.isatty(stdout):
        raise RuntimeError("入力補助は端末で実行してください。")

    with ExitStack() as stack:
        original = termios.tcgetattr(stdin)
        stack.callback(termios.tcsetattr, stdin, termios.TCSADRAIN, original)
        tty.setraw(stdin)
        display = None
        if pixels:
            from terminal_pixels import DELETE_FRAME, PixelDisplay, supports_graphics

            def emit(data):
                write_all(stdout, data)

            if not supports_graphics(stdin, emit):
                raise RuntimeError("この端末では非対応です。Kitty 画像表示に対応した端末を使用してください。")
            display = PixelDisplay(emit)
        profile = stack.enter_context(TemporaryDirectory(prefix="ttjweb-terminal-"))
        master, slave = os.openpty()
        browser_read, commands = os.pipe()
        responses, browser_write = os.pipe()
        for fd in (master, commands, responses):
            stack.callback(os.close, fd)
        actions = [(os.POSIX_SPAWN_DUP2, slave, fd) for fd in (0, 1, 2)] + [
            (os.POSIX_SPAWN_DUP2, browser_read, 3), (os.POSIX_SPAWN_DUP2, browser_write, 4),
        ]

        size = None

        def resize(*_):
            nonlocal size
            dimensions = fcntl.ioctl(stdin, termios.TIOCGWINSZ, b"\0" * 8)
            size = struct.unpack("HHHH", dimensions)
            fcntl.ioctl(master, termios.TIOCSWINSZ, dimensions)

        try:
            resize()
            pid = os.posix_spawnp(browser, [
                browser, "--remote-debugging-pipe", f"--user-data-dir={profile}",
                *(["--bitmap"] if display else []), url,
            ], os.environ, file_actions=actions, setpgroup=0)
        finally:
            for fd in (slave, browser_read, browser_write):
                os.close(fd)
        stack.callback(stop_browser, pid)

        def on_resize(*_):
            resize()
            with suppress(ProcessLookupError):
                os.kill(pid, signal.SIGWINCH)

        previous_resize = signal.signal(signal.SIGWINCH, on_resize)
        stack.callback(signal.signal, signal.SIGWINCH, previous_resize)
        stack.callback(write_all, stdout, b"\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1049l\x1b[?25h\x1b[0m")
        if display:
            stack.callback(emit, DELETE_FRAME)
            emit("\x1b]0;TTJWeb · 高解像度\x07".encode())
            write_all(stdout, b"\x1b[?1049h\x1b[?25l\x1b[?1002h\x1b[?1006h")
        write_all(stdout, b"\x1b[?2004h")

        keys = TerminalKeys()
        devtools = DevToolsInput(commands)
        ready_by = time.monotonic() + 10
        selector = stack.enter_context(selectors.DefaultSelector())
        for fd in (stdin, master, responses):
            selector.register(fd, selectors.EVENT_READ)

        def handle(events):
            for kind, value in events:
                if kind == "quit":
                    return False
                if kind == "mouse":
                    if display:
                        display.mouse(devtools, value)
                    else:
                        write_all(master, value)
                else:
                    devtools.input(kind, value)
                    if display:
                        display.request_refresh()
            return True

        last_input = 0
        while True:
            if devtools.session is None and time.monotonic() > ready_by:
                raise RuntimeError("Chromium の入力用パイプに接続できませんでした。")
            if display:
                display.update(devtools, size)
            events = selector.select(0.05)
            for event, _ in events:
                try:
                    data = os.read(event.fd, 65536)
                except OSError as error:
                    if event.fd == master and error.errno == errno.EIO:
                        data = b""
                    else:
                        raise
                if not data:
                    if devtools.session is None and event.fd != stdin:
                        raise RuntimeError("入力補助を接続する前に Carbonyl が終了しました。")
                    return 0
                if event.fd == master:
                    if not display:
                        write_all(stdout, data)
                elif event.fd == responses:
                    devtools.receive(data, display)
                else:
                    last_input = time.monotonic()
                    if not handle(keys.feed(data)):
                        return 0
            if keys.pending.startswith(b"\x1b") and time.monotonic() - last_input >= 0.05:
                if not handle(keys.feed(escape_expired=True)):
                    return 0
