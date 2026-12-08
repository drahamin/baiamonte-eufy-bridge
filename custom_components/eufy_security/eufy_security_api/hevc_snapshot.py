"""Bounded direct H264/HEVC still decoding from authorized camera media.

Adapted from the explicit-format approach in ha-eufy-sdk-bridge #214. Our
transport already receives Annex-B video, so a still need not probe an RTSP
relay a second time. This collector never opens or closes a camera session.
"""
from __future__ import annotations

import asyncio
import threading
from io import BytesIO

MAX_INPUT_BYTES = 4 * 1024 * 1024
# A floodlight can deliver more than 32 small fragments before startup returns.
# The lifetime byte budget still bounds all retained and parsed input to 4 MiB.
MAX_QUEUE_PACKETS = 256
MAX_DECODE_PIXELS = 4096 * 2160


class VideoSnapshot:
    """One capture's bounded packet queue and single-thread decoder."""

    def __init__(self, codec: str | None = None) -> None:
        self.codec = codec if codec in {"h264", "hevc"} else None
        self._queue = asyncio.Queue(maxsize=MAX_QUEUE_PACKETS)
        self._queued_bytes = 0
        self._input_bytes = 0
        self._decoder = None
        self._decode_lock = threading.Lock()
        self._closed = False
        self._decode_errors = 0
        self._packets_seen = 0

    def feed(self, data: bytes, codec: str | None = None) -> None:
        selected = {"H264": "h264", "H265": "hevc"}.get(codec) if isinstance(codec, str) else None
        if selected and self.codec and selected != self.codec:
            self.close()
            return
        if selected:
            self.codec = selected
        if self._closed or self.codec is None:
            return
        if (not data or len(data) > 2 * 1024 * 1024 or self._queue.full()
                or self._input_bytes + len(data) > MAX_INPUT_BYTES):
            self.close()
            return
        value = bytes(data)
        self._input_bytes += len(value)
        self._queued_bytes += len(value)
        self._queue.put_nowait(value)

    def close(self) -> None:
        self._closed = True
        while not self._queue.empty():
            self._queue.get_nowait()
        self._queued_bytes = 0
        self._queue.put_nowait(None)

    def _decode(self, data: bytes) -> bytes | None:
        if not self._decode_lock.acquire(blocking=False):
            return None
        try:
            return self._decode_locked(data)
        finally:
            self._decode_lock.release()

    def _decode_locked(self, data: bytes) -> bytes | None:
        import av
        if self._decoder is None:
            self._decoder = av.CodecContext.create(self.codec, "r")
            self._decoder.thread_count = 1
            self._decoder.options = {"max_pixels": str(MAX_DECODE_PIXELS)}
        try:
            packets = self._decoder.parse(data)
        except av.FFmpegError:
            self._decode_errors += 1
            return None
        for packet in packets:
            self._packets_seen += 1
            try:
                frames = self._decoder.decode(packet)
            except av.FFmpegError:
                # Joining mid-GOP must not discard a later IDR in this chunk.
                self._decode_errors += 1
                continue
            for frame in frames:
                if not 0 < frame.width <= 4096 or not 0 < frame.height <= 2160:
                    return None
                output = BytesIO()
                frame.to_image().save(output, format="JPEG", quality=92)
                image = output.getvalue()
                if 0 < len(image) <= 2 * 1024 * 1024:
                    return image
        return None

    async def image(self, timeout: float = 4) -> bytes | None:
        try:
            async with asyncio.timeout(timeout):
                while not self._closed:
                    data = await self._queue.get()
                    if data is None:
                        return None
                    self._queued_bytes -= len(data)
                    image = await asyncio.to_thread(self._decode, data)
                    if image and not self._closed:
                        return image
        except TimeoutError:
            # Some event-driven feeds provide one access unit without a following
            # delimiter. Flush this capture's parser only after its bounded wait.
            if self._decoder is not None and not self._closed:
                try:
                    return await asyncio.to_thread(self._decode, b"")
                except (ImportError, OSError, ValueError):
                    pass
            return None
        except (ImportError, OSError, ValueError):
            return None
        return None


class HevcSnapshot(VideoSnapshot):
    """Compatibility wrapper for the confirmed T8170 HEVC path."""

    def __init__(self) -> None:
        super().__init__("hevc")
