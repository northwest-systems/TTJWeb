import json
import unittest
from unittest.mock import patch

from terminal_input import DevToolsInput, TerminalKeys


class TerminalKeysTests(unittest.TestCase):
    def test_split_utf8_uses_text_and_terminal_controls_remain_keys(self):
        keys = TerminalKeys()
        events = []
        for byte in "A日本語Z".encode():
            events.extend(keys.feed(bytes([byte])))
        self.assertEqual("".join(value for kind, value in events if kind == "text"), "A日本語Z")
        self.assertEqual(list(keys.feed(b"\t\x1b[Z\r\x1b[D\x1bOB\x7f")), [
            ("key", "Tab"), ("key", "ShiftTab"), ("key", "Enter"),
            ("key", "ArrowLeft"), ("key", "ArrowDown"), ("key", "Backspace"),
        ])

    def test_bracketed_paste_mouse_and_escape_survive_split_reads(self):
        keys = TerminalKeys()
        self.assertEqual(list(keys.feed(b"\x1b[2")), [])
        self.assertEqual(list(keys.feed(b"00~" + "日\n本".encode() + b"\x1b[")), [])
        self.assertEqual(list(keys.feed(b"201~")), [("text", "日\n本")])
        for mouse in (b"\x1b[<65;35;9M", b"\x1b[M\x20\x30\x30"):
            self.assertEqual(list(keys.feed(mouse[:3])), [])
            self.assertEqual(list(keys.feed(mouse[3:])), [("mouse", mouse)])
        self.assertEqual(list(keys.feed(b"\x1b")), [])
        self.assertEqual(list(keys.feed(escape_expired=True)), [("key", "Escape")])
        self.assertEqual(list(keys.feed(b"\x03")), [("quit", None)])


class DevToolsInputTests(unittest.TestCase):
    def test_dispatches_keys_and_text_to_the_attached_page(self):
        messages = []

        def send(_, data):
            self.assertTrue(data.endswith(b"\0"))
            messages.append(json.loads(data[:-1]))

        with patch("terminal_input.write_all", side_effect=send):
            browser = DevToolsInput(7)
            browser.input("text", "日本語")
            discovery = json.dumps({"method": "Target.targetCreated", "params": {"targetInfo": {
                "type": "page", "targetId": "sample-page",
            }}}).encode() + b"\0"
            browser.receive(discovery[:8])
            browser.receive(discovery[8:])
            attach = messages[1]
            self.assertEqual(attach["method"], "Target.attachToTarget")
            self.assertEqual(attach["params"]["targetId"], "sample-page")
            browser.receive(json.dumps({"id": attach["id"], "result": {
                "sessionId": "sample-page-session",
            }}).encode() + b"\0")
            browser.input("key", "ShiftTab")
            browser.input("key", "Enter")

        self.assertEqual(messages[2]["method"], "Input.insertText")
        self.assertEqual(messages[2]["params"], {"text": "日本語"})
        self.assertTrue(all(message["sessionId"] == "sample-page-session" for message in messages[2:]))
        self.assertEqual([message["params"]["type"] for message in messages[3:]], [
            "rawKeyDown", "keyUp", "keyDown", "keyUp",
        ])
        self.assertEqual(messages[3]["params"]["key"], "Tab")
        self.assertEqual(messages[3]["params"]["modifiers"], 8)
        self.assertEqual(messages[5]["params"]["text"], "\r")



class PixelDisplayTests(unittest.TestCase):
    def test_png_transmission_is_chunked_and_uses_pane_size(self):
        from terminal_pixels import image_commands

        data = "A" * 4096 + "B" * 4
        origin, head, tail = image_commands(data, 100, 40)
        self.assertEqual(origin, b"\x1b[H")
        self.assertIn(b"a=T,f=100,i=231,c=100,r=40,C=1,q=2,m=1;", head)
        self.assertTrue(head.endswith(b"A" * 4096 + b"\x1b\\"))
        self.assertEqual(tail, b"\x1b_Gm=0;BBBB\x1b\\")

    def test_mouse_tracks_buttons_and_maps_cells_to_css_pixels(self):
        from terminal_pixels import PixelDisplay

        display = PixelDisplay(lambda data: None)
        display.size = (30, 100, 800, 480)
        calls = []

        class Browser:
            def send(self, method, event, *, page):
                self.assert_page = page
                calls.append((method, event))

        browser = Browser()
        for sequence in (b"\x1b[<35;5;3M", b"\x1b[<0;5;3M", b"\x1b[<32;6;4M",
                         b"\x1b[<0;6;4m", b"\x1b[<35;5;3M", b"\x1b[<65;5;3M"):
            display.mouse(browser, sequence)
        self.assertTrue(browser.assert_page)
        self.assertTrue(all(method == "Input.dispatchMouseEvent" for method, _ in calls))
        self.assertEqual([event["type"] for _, event in calls], [
            "mousePressed", "mouseMoved", "mouseReleased", "mouseWheel",
        ])
        self.assertEqual([event["buttons"] for _, event in calls], [1, 1, 0, 0])
        self.assertEqual((calls[0][1]["x"], calls[0][1]["y"]), (36, 40))
        self.assertEqual(calls[-1][1]["deltaY"], 100)
