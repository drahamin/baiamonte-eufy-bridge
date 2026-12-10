"""Encode one authorized Annex B stream as local multipart JPEG."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

BOUNDARY = "baiamonte-owned-preview"
VIDEO_FORMATS = {"H264": "h264", "H265": "hevc"}
MAX_INPUT_BYTES = 4 * 1024 * 1024
MAX_INPUT_PACKETS = 256
MAX_PACKET_BYTES = 2 * 1024 * 1024
OUTPUT_CHUNK_BYTES = 16 * 1024


class OwnedPreviewInput:
    """Retain only the pending input for one attempt on the HA event loop."""

    def __init__(self, attempt: str) -> None:
        self.attempt = attempt
        self.codec: str | None = None
        self.closed = False
        self._packets: deque[bytes] = deque()
        self._queued_bytes = 0
        self._available = asyncio.Event()

    def feed(self, data: list[int], codec: object) -> None:
        if self.closed:
            return
        selected = VIDEO_FORMATS.get(codec) if isinstance(codec, str) else None
        if (selected is None or (self.codec is not None and self.codec != selected)
                or not 0 < len(data) <= MAX_PACKET_BYTES
                or self._queued_bytes + len(data) > MAX_INPUT_BYTES
                or len(self._packets) >= MAX_INPUT_PACKETS):
            self.close()
            return
        try:
            packet = bytes(data)
        except (TypeError, ValueError):
            self.close()
            return
        self.codec = selected
        self._packets.append(packet)
        self._queued_bytes += len(data)
        self._available.set()

    def close(self) -> None:
        self.closed = True
        self._packets.clear()
        self._queued_bytes = 0
        self._available.set()

    async def read(self) -> bytes | None:
        while not self.closed:
            if self._packets:
                data = self._packets.popleft()
                self._queued_bytes -= len(data)
                return data
            self._available.clear()
            await self._available.wait()
        return None


async def _feed_encoder(writer: asyncio.StreamWriter, source: OwnedPreviewInput, first: bytes) -> None:
    try:
        packet = first
        while packet is not None and not source.closed:
            writer.write(packet)
            await writer.drain()
            packet = await source.read()
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        writer.close()


async def _close_encoder(process: asyncio.subprocess.Process) -> None:
    with suppress(ProcessLookupError):
        process.kill()
    # Drain asyncio's bounded pipe buffer so the subprocess transport can close.
    async with asyncio.timeout(2):
        if process.stdout is not None:
            while await process.stdout.read(OUTPUT_CHUNK_BYTES):
                pass
        await process.wait()


@asynccontextmanager
async def open_owned_mjpeg(binary: str, source: OwnedPreviewInput) -> AsyncIterator[asyncio.StreamReader]:
    """Open a bounded local FFmpeg worker with no access to camera URLs."""
    first = await source.read()
    codec = source.codec
    if first is None or source.closed or codec not in VIDEO_FORMATS.values():
        raise ValueError("Owned preview input unavailable")

    spawn = asyncio.create_task(asyncio.create_subprocess_exec(
        binary, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-protocol_whitelist", "pipe", "-threads", "1", "-max_pixels", "8847360",
        "-probesize", "32768", "-analyzeduration", "1", "-fpsprobesize", "0",
        "-f", codec, "-i", "pipe:0", "-an",
        "-filter_threads", "1", "-vf", "scale=w='min(1280,iw)':h=-2,select='not(mod(n,3))'",
        "-fps_mode", "passthrough", "-threads", "1", "-c:v", "mjpeg", "-q:v", "5",
        "-f", "mpjpeg", "-boundary_tag", BOUNDARY, "-flush_packets", "1", "pipe:1",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, limit=2 * OUTPUT_CHUNK_BYTES,
    ))
    try:
        process = await asyncio.shield(spawn)
    except asyncio.CancelledError:
        # The OS may already have spawned a child before cancellation arrives.
        with suppress(OSError, TimeoutError):
            await _close_encoder(await spawn)
        raise
    assert process.stdin is not None and process.stdout is not None
    feeder = asyncio.create_task(_feed_encoder(process.stdin, source, first))
    try:
        yield process.stdout
    finally:
        feeder.cancel()
        try:
            await _close_encoder(process)
        finally:
            await asyncio.gather(feeder, return_exceptions=True)
