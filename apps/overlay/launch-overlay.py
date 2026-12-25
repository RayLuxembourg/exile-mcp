#!/usr/bin/env python3
"""
Optional lightweight frameless always-on-top WebView wrapper for the exile-mcp PoE 2 overlay.

100% GGG ToS-safe:
- NEVER reads game memory, NEVER injects DLLs, NEVER modifies game files, NEVER sends input to PoE 2.
- Uses Win32 WM_CLIPBOARDUPDATE (with safe polling fallback) to detect standard OS clipboard text
  when the user presses Ctrl+C in-game and forwards valid PoE 2 item blocks (including localized tooltips)
  to the local companion server at http://127.0.0.1:4320/api/inspect.
- Optional click-through cursor-anchored mini-HUD mode (WS_EX_TRANSPARENT | WS_EX_LAYERED).
- Appears when an item is copied and goes back behind the game on the next click outside it, on Esc, or on switching apps.
- Registers Ctrl+Shift+O (show/hide overlay window) and Ctrl+Shift+A (ask Claude Desktop about the item).
- Optional opt-in passive hover-dwell / Alt screen-region OCR sidecar (--ocr).

Requirements:
  pip install pywebview
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request

DEFAULT_URL = os.environ.get("EXILE_MCP_OVERLAY_URL", "http://127.0.0.1:4320")
MAX_ITEM_BYTES = 64 * 1024
HTTP_TIMEOUT_SEC = 12.0

LOCALIZED_ITEM_CLASS_LABELS = frozenset({
    "item class",
    "物品类别",
    "物品種類",
    "アイテムクラス",
    "아이템 종류",
    "класс предмета",
    "ประเภทไอเทม",
    "ประเภทไอเท็ม",
    "คลาสไอเทม",
    "classe do item",
    "gegenstandsklasse",
    "classe d'objet",
    "clase de objeto",
})

LOCALIZED_RARITY_LABELS = frozenset({
    "rarity",
    "稀有度",
    "レアリティ",
    "희귀도",
    "редкость",
    "ความหายาก",
    "raridade",
    "seltenheit",
    "rareté",
    "rareza",
    "rzadkość",
})

_HEADER_LINE_RE = re.compile(r"^\s*([^:：]{1,48}?)\s*[:：]\s*(.+?)\s*$")


def _extract_label(line: str) -> str | None:
    m = _HEADER_LINE_RE.match(line)
    if not m:
        return None
    return re.sub(r"\s+", " ", m.group(1)).strip().lower()


def looks_like_poe2_item(text: str) -> bool:
    """Detects English and localized PoE 2 tooltip clipboard text (matching src/crafting/parser.ts)."""
    if not text or len(text.encode("utf-8", errors="ignore")) > MAX_ITEM_BYTES:
        return False
    lines = [line.strip() for line in text.replace("\r\n", "\n").split("\n") if line.strip()]
    if len(lines) < 3:
        return False
    first_label = _extract_label(lines[0])
    # Some copies start at "Rarity:" with no "Item Class:" line above it.
    if first_label not in LOCALIZED_ITEM_CLASS_LABELS and first_label not in LOCALIZED_RARITY_LABELS:
        return False
    has_rarity = any((_extract_label(line) in LOCALIZED_RARITY_LABELS) for line in lines[:6])
    has_sep = any(line.startswith("--------") for line in lines[1:])
    return has_rarity and has_sep


def read_windows_clipboard() -> str | None:
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    CF_UNICODETEXT = 13
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32

    user32.OpenClipboard.argtypes = [wintypes.HWND]
    user32.OpenClipboard.restype = wintypes.BOOL
    user32.GetClipboardData.argtypes = [wintypes.UINT]
    user32.GetClipboardData.restype = wintypes.HANDLE
    user32.CloseClipboard.argtypes = []
    user32.CloseClipboard.restype = wintypes.BOOL
    kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalLock.restype = wintypes.LPVOID
    kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalUnlock.restype = wintypes.BOOL

    if not user32.OpenClipboard(None):
        return None  # held by another program (the game is still writing it): the caller retries
    try:
        handle = user32.GetClipboardData(CF_UNICODETEXT)
        if not handle:
            return ""  # an image or file was copied
        ptr = kernel32.GlobalLock(handle)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(handle)
    finally:
        user32.CloseClipboard()


def _clipboard_sequence_number() -> int:
    if sys.platform != "win32":
        return 0
    import ctypes

    return int(ctypes.windll.user32.GetClipboardSequenceNumber())


def _build_headers(auth_token: str | None) -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    if auth_token:
        headers["Authorization"] = f"Bearer {auth_token}"
    return headers


def post_item_to_server(
    base_url: str,
    raw_text: str,
    *,
    targets: list[str] | None = None,
    live_comps: bool = False,
    auth_token: str | None = None,
    league: str | None = None,
    build_path: str | None = None,
    source: str = "clipboard",
    timeout_sec: float = HTTP_TIMEOUT_SEC,
) -> bool:
    endpoint = base_url.rstrip("/") + "/api/inspect"
    payload: dict[str, object] = {
        "rawText": raw_text,
        "broadcast": True,
        "source": source,
    }
    if targets:
        payload["targets"] = targets
    if live_comps:
        payload["liveComps"] = True
    if league:
        payload["league"] = league
    if build_path:
        payload["buildPath"] = build_path
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=data,
        headers=_build_headers(auth_token),
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            resp.read()
        return True
    except (urllib.error.URLError, TimeoutError, OSError):
        return False


def _get_cursor_pos_windows() -> tuple[int, int] | None:
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    pt = wintypes.POINT()
    if ctypes.windll.user32.GetCursorPos(ctypes.byref(pt)):
        return int(pt.x), int(pt.y)
    return None


def _apply_click_through_windows(hwnd: int, enable: bool, alpha: int = 235) -> bool:
    """Applies WS_EX_TRANSPARENT | WS_EX_LAYERED so mouse clicks pass cleanly to PoE 2."""
    if sys.platform != "win32" or not hwnd:
        return False
    import ctypes

    GWL_EXSTYLE = -20
    WS_EX_LAYERED = 0x00080000
    WS_EX_TRANSPARENT = 0x00000020
    WS_EX_NOACTIVATE = 0x08000000
    LWA_ALPHA = 0x00000002

    user32 = ctypes.windll.user32
    style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    if enable:
        new_style = style | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE
    else:
        new_style = style & ~(WS_EX_TRANSPARENT | WS_EX_NOACTIVATE)
    user32.SetWindowLongW(hwnd, GWL_EXSTYLE, new_style)
    if enable:
        user32.SetLayeredWindowAttributes(hwnd, 0, max(120, min(255, alpha)), LWA_ALPHA)
    return True


def _anchor_window_near_cursor(hwnd: int, width: int, height: int) -> None:
    """Positions the mini-HUD near the user cursor without stealing focus (SWP_NOACTIVATE)."""
    if sys.platform != "win32" or not hwnd:
        return
    import ctypes

    pos = _get_cursor_pos_windows()
    if not pos:
        return
    user32 = ctypes.windll.user32
    screen_w = user32.GetSystemMetrics(0) or 1920
    screen_h = user32.GetSystemMetrics(1) or 1080
    offset_x, offset_y = 22, 18
    x = pos[0] + offset_x
    y = pos[1] + offset_y
    if x + width > screen_w - 12:
        x = max(12, pos[0] - width - offset_x)
    if y + height > screen_h - 12:
        y = max(12, screen_h - height - 12)
    SWP_NOSIZE = 0x0001
    SWP_NOZORDER = 0x0004
    SWP_NOACTIVATE = 0x0010
    user32.SetWindowPos(hwnd, 0, int(x), int(y), 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)


def _find_overlay_hwnd(title: str) -> int:
    if sys.platform != "win32":
        return 0
    import ctypes

    return int(ctypes.windll.user32.FindWindowW(None, title) or 0)


class OverlayVisibility:
    """Shows the HUD for an item and puts it away again when the player goes back to the game."""

    SW_HIDE = 0
    SW_SHOWNOACTIVATE = 4
    VK_LBUTTON, VK_RBUTTON, VK_ESCAPE = 0x01, 0x02, 0x1B

    def __init__(self, title: str) -> None:
        import ctypes

        self.user32 = ctypes.windll.user32
        self.title = title
        self.shown = True
        self.pinned = False
        # The window the HUD belongs over, normally the game.
        self.home = int(self.user32.GetForegroundWindow() or 0)
        self._return_with_home = False

    def show(self) -> None:
        hwnd = _find_overlay_hwnd(self.title)
        front = int(self.user32.GetForegroundWindow() or 0)
        if front and front != hwnd:
            self.home = front
        # Never takes the keyboard away from the game.
        self.user32.ShowWindow(hwnd, self.SW_SHOWNOACTIVATE)
        self.shown = True
        self._return_with_home = False
        self._pressed()  # forget clicks made while hidden

    def hide(self) -> None:
        hwnd = _find_overlay_hwnd(self.title)
        had_focus = int(self.user32.GetForegroundWindow() or 0) == hwnd
        self.user32.ShowWindow(hwnd, self.SW_HIDE)
        self.shown = False
        if had_focus and self.home:
            self.user32.SetForegroundWindow(self.home)

    def toggle(self) -> None:
        if self.shown:
            self._return_with_home = False
            self.hide()
        else:
            self.show()

    def _home_is_game(self) -> bool:
        import ctypes

        title = ctypes.create_unicode_buffer(64)
        self.user32.GetWindowTextW(self.home, title, 64)
        return title.value.startswith("Path of Exile")

    def _pressed(self) -> tuple[bool, bool]:
        # The low bit catches a press that started and ended between two checks.
        down = [self.user32.GetAsyncKeyState(k) & 0x8001 != 0 for k in (self.VK_LBUTTON, self.VK_RBUTTON, self.VK_ESCAPE)]
        return down[0] or down[1], down[2]

    def _cursor_inside(self, hwnd: int) -> bool:
        import ctypes
        from ctypes import wintypes

        rect = wintypes.RECT()
        pos = _get_cursor_pos_windows()
        self.user32.GetWindowRect(hwnd, ctypes.byref(rect))
        return pos is not None and rect.left <= pos[0] < rect.right and rect.top <= pos[1] < rect.bottom

    def tick(self) -> None:
        hwnd = _find_overlay_hwnd(self.title)
        if not hwnd:
            return
        clicked, escaped = self._pressed()
        front = int(self.user32.GetForegroundWindow() or 0)
        if not self.shown:
            if self.pinned and self._return_with_home and front == self.home:
                self.show()
            return
        if escaped and (front == hwnd or not self.pinned):
            self.hide()
        elif front and front not in (hwnd, self.home):
            # Another app is in front; a pinned HUD comes back with the game.
            self._return_with_home = self.pinned
            self.hide()
        elif clicked and not self.pinned and not self._cursor_inside(hwnd):
            self.hide()

    def run(self, stop_event: threading.Event) -> None:
        for _ in range(40):
            if _find_overlay_hwnd(self.title):
                break
            stop_event.wait(0.15)
        # Windows activates a new window even when it starts hidden, so give the keyboard back.
        stop_event.wait(1.0)
        if int(self.user32.GetForegroundWindow() or 0) == _find_overlay_hwnd(self.title) and self.home:
            self.user32.SetForegroundWindow(self.home)
        if self._home_is_game():
            self.shown = False
        else:
            self.show()
        while not stop_event.is_set():
            self.tick()
            stop_event.wait(0.04)


def clipboard_poll_loop(
    base_url: str,
    stop_event: threading.Event,
    *,
    interval_sec: float = 0.2,
    on_item: object | None = None,
    forward_kwargs: dict[str, object] | None = None,
) -> None:
    kwargs = forward_kwargs or {}
    last_sequence: int | None = None
    while not stop_event.is_set():
        try:
            # The sequence number changes on every copy, so re-copying the same item re-prices it,
            # and the clipboard is only opened when something was actually copied.
            sequence = _clipboard_sequence_number()
            if sequence != last_sequence:
                text = read_windows_clipboard()
                if text is not None:
                    last_sequence = sequence
                if text and looks_like_poe2_item(text):
                    threading.Thread(
                        target=post_item_to_server, args=(base_url, text), kwargs=kwargs, daemon=True
                    ).start()
                    if callable(on_item):
                        on_item()
        except Exception as exc:
            print(f"Clipboard watcher: {exc}", file=sys.stderr)
        stop_event.wait(interval_sec)


def hotkey_loop_windows(
    window: object,
    visibility: OverlayVisibility,
    stop_event: threading.Event,
) -> None:
    """
    Registers:
      - Ctrl+Shift+O: toggle overlay visibility
      - Ctrl+Shift+A: open Claude Desktop with the current item
    """
    if sys.platform != "win32":
        return
    import ctypes
    from ctypes import wintypes

    MOD_CONTROL = 0x0002
    MOD_SHIFT = 0x0004
    MOD_NOREPEAT = 0x4000
    VK_O = 0x4F
    VK_A = 0x41
    WM_HOTKEY = 0x0312
    HOTKEY_TOGGLE_ID = 1
    HOTKEY_AI_ID = 2

    user32 = ctypes.windll.user32
    has_toggle = bool(user32.RegisterHotKey(None, HOTKEY_TOGGLE_ID, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_O))
    has_ai = bool(user32.RegisterHotKey(None, HOTKEY_AI_ID, MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_A))
    if not has_toggle and not has_ai:
        return

    msg = wintypes.MSG()
    PM_REMOVE = 0x0001
    try:
        while not stop_event.is_set():
            while user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, PM_REMOVE):
                if msg.message == WM_HOTKEY and msg.wParam == HOTKEY_TOGGLE_ID:
                    visibility.toggle()
                elif msg.message == WM_HOTKEY and msg.wParam == HOTKEY_AI_ID:
                    try:
                        window.evaluate_js("document.getElementById('askAiBtn').click()")  # type: ignore[attr-defined]
                    except Exception:
                        pass
            stop_event.wait(0.08)
    finally:
        if has_toggle:
            user32.UnregisterHotKey(None, HOTKEY_TOGGLE_ID)
        if has_ai:
            user32.UnregisterHotKey(None, HOTKEY_AI_ID)


class PageApi:
    """Functions the HUD page can call."""

    def __init__(self, visibility: OverlayVisibility | None) -> None:
        self._visibility = visibility

    def can_hide(self) -> bool:
        return self._visibility is not None

    def hide(self) -> None:
        if self._visibility:
            self._visibility.hide()

    def set_pinned(self, pinned: bool) -> None:
        if self._visibility:
            self._visibility.pinned = bool(pinned)

    def open_claude(self, url: str) -> bool:
        if sys.platform != "win32" or not str(url).startswith("claude://code/new?"):
            return False
        try:
            os.startfile(url)
            return True
        except OSError:
            return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Launch the ToS-safe exile-mcp PoE 2 overlay HUD.")
    parser.add_argument("--url", default=DEFAULT_URL, help=f"Overlay server URL (default: {DEFAULT_URL})")
    parser.add_argument("--width", type=int, default=460, help="Window width in pixels")
    parser.add_argument("--height", type=int, default=720, help="Window height in pixels")
    parser.add_argument("--x", type=int, default=24, help="Initial X position")
    parser.add_argument("--y", type=int, default=24, help="Initial Y position")
    parser.add_argument("--no-clipboard", action="store_true", help="Disable Windows Ctrl+C clipboard watcher")
    parser.add_argument("--no-hotkey", action="store_true", help="Disable Ctrl+Shift+O / Ctrl+Shift+A hotkeys")
    parser.add_argument("--targets", default="", help="Optional comma-separated craft targets")
    parser.add_argument("--live-comps", action="store_true", help="Forward liveComps=true on clipboard inspect")
    parser.add_argument("--auth-token", default=os.environ.get("EXILE_MCP_OVERLAY_TOKEN", ""), help="Optional Bearer token")
    parser.add_argument("--league", default=os.environ.get("EXILE_MCP_LEAGUE", ""), help="Optional PoE 2 league name")
    parser.add_argument("--build-path", default="", help="Optional PoB2 .xml build path to forward")
    parser.add_argument("--mini-hud", action="store_true", help="Enable click-through cursor-anchored mini-HUD mode")
    parser.add_argument("--ocr", action="store_true", help="Enable opt-in passive hover-dwell / Alt local OCR helper")
    args = parser.parse_args()

    try:
        import webview  # type: ignore[import-not-found]
    except ImportError:
        print(
            "pywebview is required for the frameless desktop overlay.\n"
            "Install it with:\n"
            "  pip install pywebview\n\n"
            f"Or open {args.url} directly in any browser on Windows, macOS, or Linux.",
            file=sys.stderr,
        )
        return 1

    targets = [t.strip() for t in args.targets.split(",") if t.strip()] if args.targets else None
    auth_token = args.auth_token.strip() or None
    league = args.league.strip() or None
    build_path = args.build_path.strip() or None
    stop_event = threading.Event()
    window_title = "exile-mcp Overlay"

    width = min(args.width, 360) if args.mini_hud else args.width
    height = min(args.height, 260) if args.mini_hud else args.height

    # The mini-HUD lets clicks through and follows the cursor, so it stays up.
    visibility = OverlayVisibility(window_title) if sys.platform == "win32" and not args.mini_hud else None

    window = webview.create_window(
        window_title,
        url=f"{args.url}?token={auth_token}" if auth_token and "token=" not in args.url else args.url,
        width=width,
        height=height,
        x=args.x,
        y=args.y,
        frameless=True,
        on_top=True,
        easy_drag=False,
        background_color="#17211f",
        js_api=PageApi(visibility),
        # Starting it during a fight must not cover the game; `run` decides when to show it.
        hidden=visibility is not None,
    )

    forward_kwargs: dict[str, object] = {
        "targets": targets,
        "live_comps": bool(args.live_comps),
        "auth_token": auth_token,
        "league": league,
        "build_path": build_path,
    }

    def on_item() -> None:
        if visibility:
            visibility.show()
            return
        if not args.mini_hud or sys.platform != "win32":
            return
        hwnd = _find_overlay_hwnd(window_title)
        if hwnd:
            _anchor_window_near_cursor(hwnd, width, height)

    def on_start() -> None:
        if args.mini_hud and sys.platform == "win32":
            def apply_mini_style() -> None:
                for _ in range(20):
                    hwnd = _find_overlay_hwnd(window_title)
                    if hwnd:
                        _apply_click_through_windows(hwnd, True)
                        return
                    stop_event.wait(0.15)
            threading.Thread(target=apply_mini_style, daemon=True).start()

        if visibility:
            threading.Thread(target=visibility.run, args=(stop_event,), daemon=True).start()

        if sys.platform == "win32" and not args.no_clipboard:
            t_clip = threading.Thread(
                target=clipboard_poll_loop,
                args=(args.url, stop_event),
                kwargs={"on_item": on_item, "forward_kwargs": forward_kwargs},
                daemon=True,
            )
            t_clip.start()

        if visibility and not args.no_hotkey:
            t_key = threading.Thread(
                target=hotkey_loop_windows,
                args=(window, visibility, stop_event),
                daemon=True,
            )
            t_key.start()

        if args.ocr:
            try:
                import ocr_worker  # type: ignore[import-not-found]
                t_ocr = threading.Thread(
                    target=ocr_worker.run_ocr_loop,
                    kwargs={
                        "base_url": args.url,
                        "stop_event": stop_event,
                        "auth_token": auth_token,
                        "live_comps": bool(args.live_comps),
                        "league": league,
                    },
                    daemon=True,
                )
                t_ocr.start()
            except Exception as exc:
                print(f"OCR worker disabled: {exc}", file=sys.stderr)

    try:
        webview.start(on_start)
    finally:
        stop_event.set()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
