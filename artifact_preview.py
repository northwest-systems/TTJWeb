"""Read bounded artifact previews from explicitly allowed directories."""
import base64
import os
import re
import stat
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import url2pathname

MAX_PREVIEW_BYTES = 2 * 1024 * 1024
IMAGE_TYPES = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
)


class PreviewError(ValueError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def denied():
    return PreviewError(403, "許可された成果物フォルダのファイルを指定してください。")


def artifact_path(value):
    if value.lower().startswith("file:"):
        uri = urlsplit(value)
        if uri.netloc.lower() not in {"", "localhost"} or uri.query or uri.fragment:
            raise denied()
        value = url2pathname(uri.path)
    if (not value or any(ord(char) < 32 for char in value)
            or value.startswith(("//", "\\"))
            or ".." in re.split(r"[/\\]", value)):
        raise denied()
    path = Path(value)
    if path.anchor and not path.is_absolute():
        raise denied()
    if any(":" in part for part in path.parts if part != path.anchor):
        raise denied()
    if os.name == "nt" and any(part.endswith((".", " ")) or Path(part).is_reserved()
                              for part in path.parts if part != path.anchor):
        raise denied()
    return path


def read_open_file(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise denied()
    if info.st_size > MAX_PREVIEW_BYTES:
        raise PreviewError(413, "成果物がプレビューの上限を超えています。")
    with os.fdopen(fd, "rb", closefd=False) as stream:
        data = stream.read(MAX_PREVIEW_BYTES + 1)
    if len(data) > MAX_PREVIEW_BYTES:
        raise PreviewError(413, "成果物がプレビューの上限を超えています。")
    return data


def read_inside(root, relative):
    parts = relative.parts
    if not parts:
        raise denied()
    if os.name != "nt":
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        directory = os.open(root.anchor, directory_flags)
        try:
            for part in (*root.parts[1:], *parts[:-1]):
                child = os.open(part, directory_flags, dir_fd=directory)
                os.close(directory)
                directory = child
            fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            try:
                return read_open_file(fd)
            finally:
                os.close(fd)
        finally:
            os.close(directory)

    import ctypes
    import msvcrt
    from ctypes import wintypes

    path = root
    for part in parts:
        path /= part
        info = path.lstat()
        if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise denied()
    if not stat.S_ISREG(info.st_mode):
        raise denied()
    with path.open("rb") as stream:
        # Validate the opened handle as well, including concurrent path changes.
        get_final_path = ctypes.windll.kernel32.GetFinalPathNameByHandleW
        get_final_path.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD)
        get_final_path.restype = wintypes.DWORD
        buffer = ctypes.create_unicode_buffer(32768)
        size = get_final_path(msvcrt.get_osfhandle(stream.fileno()), buffer, len(buffer), 0)
        if not 0 < size < len(buffer) or Path(buffer.value.removeprefix("\\\\?\\")) != path:
            raise denied()
        return read_open_file(stream.fileno())


def preview(value, roots, *, kind=""):
    path = artifact_path(value)
    for root in roots:
        candidate = path if path.is_absolute() else root / path
        if not candidate.is_relative_to(root):
            continue
        try:
            data = read_inside(root, candidate.relative_to(root))
        except FileNotFoundError:
            continue
        except (OSError, ValueError) as error:
            if isinstance(error, PreviewError):
                raise
            raise denied() from error
        mime = next((mime for magic, mime in IMAGE_TYPES if data.startswith(magic)), None)
        if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
            mime = "image/webp"
        if mime:
            return {"kind": "image", "mime": mime, "data": base64.b64encode(data).decode("ascii")}
        try:
            content = data.decode("utf-8-sig")
        except UnicodeDecodeError as error:
            raise PreviewError(415, "このファイル形式はプレビューできません。") from error
        if any(ord(char) < 32 and char not in "\t\r\n" for char in content):
            raise PreviewError(415, "このファイル形式はプレビューできません。")
        markdown = kind == "report" or candidate.suffix.lower() in {".md", ".markdown"}
        return {"kind": "markdown" if markdown else "text", "content": content}
    if roots and (not path.is_absolute() or any(path.is_relative_to(root) for root in roots)):
        raise PreviewError(404, "成果物が見つかりません。")
    raise denied()
