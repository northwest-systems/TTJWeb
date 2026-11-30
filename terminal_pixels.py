"""Display Chromium frames in terminals that support Kitty graphics."""

import base64
import os
import re
import select
import struct
import time

IMAGE_ID = 231
DELETE_FRAME = f"\x1b_Ga=d,d=I,i={IMAGE_ID},q=2\x1b\\".encode()
MOUSE = re.compile(rb"\x1b\[<(\d+);(\d+);(\d+)([Mm])")


def supports_graphics(stdin, emit):
    emit(b"\x1b_Ga=q,i=31,s=1,v=1,f=24;AAAA\x1b\\")
    end = time.monotonic() + 2
    reply = b""
    while time.monotonic() < end:
        ready, _, _ = select.select([stdin], [], [], max(0, end - time.monotonic()))
        if not ready:
            break
        received = os.read(stdin, 1024)
        if not received:
            break
        reply += received
        if b"\x1b_Gi=31;OK\x1b\\" in reply:
            return True
    return False


def image_commands(encoded, cols, rows):
    yield b"\x1b[H"
    for offset in range(0, len(encoded), 4096):
        piece = encoded[offset:offset + 4096].encode("ascii")
        more = int(offset + 4096 < len(encoded))
        control = f"m={more}"
        if offset == 0:
            control = f"a=T,f=100,i={IMAGE_ID},c={cols},r={rows},C=1,q=2,{control}"
        yield b"\x1b_G" + control.encode("ascii") + b";" + piece + b"\x1b\\"


class PixelDisplay:
    def __init__(self, emit):
        self.emit = emit
        self.size = None
        self.request_id = None
        self.deadline = 0
        self.frame = None
        self.buttons = 0

    def request_refresh(self):
        self.deadline = 0

    def update(self, browser, size):
        rows, cols, width, height = size
        rows, cols = rows or 24, cols or 80
        size = rows, cols, width or cols * 8, height or rows * 16
        if not browser.session:
            return
        if size != self.size:
            self.size = size
            self.frame = None
            self.request_refresh()
            browser.send("Emulation.setDeviceMetricsOverride", {
                "width": size[2], "height": size[3], "deviceScaleFactor": 1, "mobile": False,
            }, page=True)
        if self.request_id is None and time.monotonic() >= self.deadline:
            self.request_id = browser.send("Page.captureScreenshot", {
                "format": "png", "fromSurface": True,
            }, page=True)
            self.deadline = time.monotonic() + 0.1

    def receive(self, message):
        if self.request_id is None or message.get("id") != self.request_id:
            return
        self.request_id = None
        frame = message.get("result", {}).get("data")
        if not frame:
            return
        if frame == self.frame:
            self.deadline = max(self.deadline, time.monotonic() + 0.35)
            return
        rows, cols, width, height = self.size
        header = base64.b64decode(frame[:32])
        if len(header) != 24 or struct.unpack("!II", header[16:]) != (width, height):
            return
        self.frame = frame
        self.emit(b"".join(image_commands(frame, cols, rows)))

    def mouse(self, browser, sequence):
        match = MOUSE.fullmatch(sequence)
        if not (match and self.size):
            return
        flags, col, row = (int(value) for value in match.groups()[:3])
        rows, cols, width, height = self.size
        modifiers = (8 if flags & 4 else 0) | (1 if flags & 8 else 0) | (2 if flags & 16 else 0)
        event = {
            "x": min(width - 1, (max(col, 1) - 0.5) * width / cols),
            "y": min(height - 1, (max(row, 1) - 0.5) * height / rows),
            "modifiers": modifiers,
        }
        button = flags & 3
        if flags & 64:
            dx, dy = ((0, -100), (0, 100), (-100, 0), (100, 0))[button]
            event.update(type="mouseWheel", deltaX=dx, deltaY=dy)
        elif flags & 32:
            if not self.buttons:
                return
            event.update(type="mouseMoved")
        elif button < 3:
            pressed = match.group(4) == b"M"
            bit = (1, 4, 2)[button]
            self.buttons = self.buttons | bit if pressed else self.buttons & ~bit
            event.update(
                type="mousePressed" if pressed else "mouseReleased",
                button=("left", "middle", "right")[button], clickCount=1,
            )
        else:
            return
        browser.send("Input.dispatchMouseEvent", dict(event, buttons=self.buttons), page=True)
        self.request_refresh()
