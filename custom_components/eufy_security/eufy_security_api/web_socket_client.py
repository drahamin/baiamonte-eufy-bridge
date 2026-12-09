import asyncio
import logging
from collections import OrderedDict
from collections.abc import Callable, Coroutine
from typing import Any, Text

import aiohttp

from .exceptions import (
    DeviceNotInitializedYetException,
    WebSocketConnectionException,
)

_LOGGER: logging.Logger = logging.getLogger(__package__)


class WebSocketClient:
    """Websocket Client to communicate with eufy-security-ws"""

    def __init__(
        self,
        host: str,
        port: int,
        session: aiohttp.ClientSession,
        open_callback: Callable[[], Coroutine[Any, Any, None]],
        message_callback: Callable[[], Coroutine[Any, Any, None]],
        close_callback: Callable[[], Coroutine[Any, Any, None]],
        error_callback: Callable[[Text], Coroutine[Any, Any, None]],
    ) -> None:
        self.host = host
        self.port = port
        self.session = session
        self.open_callback = open_callback
        self.message_callback = message_callback
        self.close_callback = close_callback
        self.error_callback = error_callback

        self.socket: aiohttp.ClientWebSocketResponse | None = None
        self.task: asyncio.Task | None = None
        self.event_task: asyncio.Task | None = None
        self._pending_events: OrderedDict[tuple, dict] = OrderedDict()
        self._event_ready = asyncio.Event()
        self._event_errors = 0
        self._ordered_event_seq = 0
        self._pending_media_bytes = 0
        self._event_media_sizes: dict[tuple, int] = {}
        self._dropped_media = 0
        self._connection_lock = asyncio.Lock()

    async def connect(self):
        """Open one owned connection and reap workers from its predecessor."""
        async with self._connection_lock:
            if self.available and self.task is not None and not self.task.done():
                return
            await self._disconnect_owned()
            try:
                self.socket = await self.session.ws_connect(
                    f"ws://{self.host}:{self.port}", heartbeat=60, compress=0
                )
            except Exception as exc:
                raise WebSocketConnectionException(
                    "Connection to add-on was broken. please reload the integration!"
                ) from exc
            worker = asyncio.create_task(self._process_events())
            self.event_task = worker
            self.task = asyncio.create_task(self._receive_connection(self.socket, worker))
            self.task.add_done_callback(self._on_close)
            try:
                await self._on_open()
            except BaseException:
                await self._disconnect_owned()
                raise

    async def _receive_connection(self, socket, worker):
        """Receive and close only this connection's socket and event worker."""
        try:
            await self._process_messages(socket)
        finally:
            if self.event_task is worker:
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
                self.event_task = None
            if not socket.closed:
                try:
                    await asyncio.wait_for(socket.close(), timeout=5)
                except (Exception, asyncio.CancelledError):
                    pass

    def _clear_pending_events(self):
        self._pending_events.clear()
        self._event_media_sizes.clear()
        self._pending_media_bytes = 0
        self._event_ready.clear()

    async def _disconnect_owned(self):
        receiver, worker, socket = self.task, self.event_task, self.socket
        # Invalidate callbacks before cancellation: an old receive callback must
        # never clear a replacement socket or fail the new connection's requests.
        self.task = self.event_task = self.socket = None
        current = asyncio.current_task()
        tasks = [task for task in (receiver, worker) if task is not None and task is not current]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if socket is not None and not socket.closed:
            await asyncio.wait_for(socket.close(), timeout=5)
        self._clear_pending_events()
        if current in (receiver, worker):
            # A callback can request shutdown from inside its own worker. Never
            # await that worker, and let it exit at its next cooperative yield.
            current.cancel()

    async def disconnect(self):
        """Close and await all workers owned by this client."""
        async with self._connection_lock:
            await self._disconnect_owned()

    async def _on_open(self) -> None:
        if self.open_callback is not None:
            await self.open_callback()

    async def _process_messages(self, socket=None):
        async for msg in (socket if socket is not None else self.socket):
            if msg.type == aiohttp.WSMsgType.TEXT:
                await self._on_message(msg)
            elif msg.type in {
                aiohttp.WSMsgType.CLOSE,
                aiohttp.WSMsgType.CLOSED,
                aiohttp.WSMsgType.CLOSING,
            }:
                return
            elif msg.type == aiohttp.WSMsgType.ERROR:
                # aiohttp places the transport exception in ``data`` for ERROR
                # frames. End the receive loop cleanly so the coordinator's
                # close callback can reconnect; raising here leaves a noisy
                # unhandled task exception and can strand entities unavailable.
                _LOGGER.warning(
                    "Bridge WebSocket transport error; reconnecting: %s", msg.data
                )
                return
            else:
                _LOGGER.debug("Ignored unsupported bridge WebSocket frame type")

    async def _on_message(self, message):
        try:
            if self.message_callback is not None:
                payload = message.json()
                # Results unblock bridge commands and inventory reads, so process
                # them immediately. Device/station events can arrive in bursts of
                # thousands on a large account; coalesce those on a separate,
                # bounded worker so they can never starve Home Assistant's HTTP
                # server or delay a command response behind stale state changes.
                if payload.get("type") == "event":
                    self._queue_event(payload)
                else:
                    await self.message_callback(payload)
        except DeviceNotInitializedYetException:
            _LOGGER.debug(
                "Ignored device event received before inventory initialization"
            )
        except Exception as exc:
            _LOGGER.error("Unable to process WebSocket message: %s", type(exc).__name__)

    def _queue_event(self, payload: dict) -> None:
        """Coalesce state snapshots; preserve media, lifecycle and evidence order."""
        event = payload.get("event") or {}
        key = (
            event.get("source"),
            event.get("serialNumber"),
            event.get("event"),
            event.get("name"),
        )
        # Video packets are interdependent: replacing an IDR/SPS with a later
        # P-frame makes every subsequent packet undecodable. Other replies and
        # lifecycle events also represent actions, rather than replaceable state.
        if event.get("event") not in ("property changed", "raw property changed", "property metadata changed"):
            self._ordered_event_seq = getattr(self, "_ordered_event_seq", 0) + 1
            key = (*key, self._ordered_event_seq)
        buffer = event.get("buffer")
        media_size = len(buffer.get("data", [])) if isinstance(buffer, dict) and isinstance(buffer.get("data"), list) else 0
        sizes = self._event_media_sizes
        if media_size + self._pending_media_bytes > 4 * 1024 * 1024:
            self._dropped_media = min(self._dropped_media + 1, 1_000_000)
            if self._dropped_media == 1 or self._dropped_media % 100 == 0:
                _LOGGER.warning("Eufy media burst exceeded the bounded event queue")
            return
        if key in self._pending_events:
            self._pending_events.pop(key)
            self._pending_media_bytes -= sizes.pop(key, 0)
        elif len(self._pending_events) >= 512:
            # Prefer dropping an old state snapshot over a queued keyframe.
            oldest = next((item for item in self._pending_events if len(item) == 4), next(iter(self._pending_events)))
            self._pending_events.pop(oldest)
            self._pending_media_bytes -= sizes.pop(oldest, 0)
            _LOGGER.warning("Dropped oldest Eufy event from the bounded Core queue")
        self._pending_events[key] = payload
        if media_size:
            sizes[key] = media_size
            self._pending_media_bytes += media_size
        self._event_ready.set()

    async def _process_events(self) -> None:
        """Drain coalesced events cooperatively and keep Core responsive."""
        try:
            while True:
                await self._event_ready.wait()
                while self._pending_events:
                    key, payload = self._pending_events.popitem(last=False)
                    size = getattr(self, "_event_media_sizes", {}).pop(key, 0)
                    self._pending_media_bytes = max(0, getattr(self, "_pending_media_bytes", 0) - size)
                    if self.message_callback is not None:
                        try:
                            await self.message_callback(payload)
                        except DeviceNotInitializedYetException:
                            _LOGGER.debug("Skipped Eufy event before product initialization")
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:
                            self._event_errors = min(getattr(self, "_event_errors", 0) + 1, 1_000_000)
                            # Never log event contents, names or private media.
                            # Bound repeated malformed-input logging as well.
                            if self._event_errors == 1 or (self._event_errors < 1_000_000 and self._event_errors % 100 == 0):
                                _LOGGER.warning("Skipped invalid Eufy event; worker remains active: %s", type(exc).__name__)
                    # Explicitly hand control back to Home Assistant between every
                    # state update; large Eufy accounts must not monopolize a loop
                    # iteration even when the bridge reconnects many stations.
                    await asyncio.sleep(0)
                self._event_ready.clear()
        except asyncio.CancelledError:
            return

    async def _on_error(self, error: Text = "Unspecified") -> None:
        if self.error_callback is not None:
            await self.error_callback(error)

    def _on_close(self, future="") -> None:
        if future is not self.task:
            if future and future.done() and not future.cancelled():
                future.exception()
            return
        if future and future.done() and not future.cancelled():
            future.exception()
        self.task = None
        self.socket = None
        self._clear_pending_events()
        _LOGGER.debug("Bridge WebSocket receive loop ended")
        if self.close_callback is not None:
            self.close_callback(future)

    async def send_message(self, message):
        """Send message to websocket"""
        if self.socket is None or self.socket.closed:
            raise WebSocketConnectionException(
                "Connection to Baiamonte eufy Bridge is closed"
            )
        await self.socket.send_str(message)

    @property
    def available(self) -> bool:
        return self.socket is not None and not self.socket.closed
