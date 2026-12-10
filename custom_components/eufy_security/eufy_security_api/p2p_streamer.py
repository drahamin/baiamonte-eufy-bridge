"""Module to handle go2rtc interactions"""

from __future__ import annotations

import asyncio
import logging

import aiohttp

from .const import GO2RTC_API_PORT, GO2RTC_API_URL, STREAM_TIMEOUT_SECONDS

_LOGGER: logging.Logger = logging.getLogger(__package__)


class P2PStreamer:
    """Class to manage external stream provider and byte based ffmpeg streaming"""

    def __init__(self, camera) -> None:
        self.camera = camera
        self.retry = None

    async def chunk_generator(self, queue, queue_name, generation):
        retry_count = 0
        max_retry_count = int(STREAM_TIMEOUT_SECONDS / 0.1)
        while (
            retry_count < max_retry_count
            and self.retry is not False
            and generation == self.camera._stream_generation
        ):
            try:
                item = queue.popleft()
                # _LOGGER.debug(f"chunk_generator {queue_name} yield data {retry_count} - {len(item)}")
                retry_count = 0
                yield item
            except IndexError:
                retry_count = retry_count + 1
                await asyncio.sleep(0.1)

    async def write_bytes(self, queue, queue_name, generation):
        url = GO2RTC_API_URL.format(
            self.camera.config.rtsp_server_address, GO2RTC_API_PORT
        )
        url = f"{url}?dst={str(self.camera.serial_no)}"

        if generation != self.camera._stream_generation or self.retry is False:
            return
        try:
            async with aiohttp.ClientSession() as session:
                resp = await session.post(
                    url,
                    data=self.chunk_generator(queue, queue_name, generation),
                    timeout=aiohttp.ClientTimeout(total=None, connect=5),
                )
                if generation != self.camera._stream_generation:
                    return
                _LOGGER.debug("P2P stream relay response status %s", resp.status)
                if resp is not None and resp.status is not None:
                    if resp.status == 500:
                        self.retry = self.retry is not False
                if self.retry is None:
                    self.retry = False

            _LOGGER.debug("write_bytes - post ended - {self.retry}")
        except (
            asyncio.exceptions.TimeoutError,
            asyncio.exceptions.CancelledError,
        ):
            # live stream probabaly stopped, handle peacefully
            _LOGGER.debug("P2P stream relay ended without retry")
            if generation == self.camera._stream_generation:
                self.retry = False
        except aiohttp.client_exceptions.ServerDisconnectedError:
            # connection to go2rtc server is broken, try again``
            _LOGGER.debug("P2P stream relay disconnected; retrying")
            if generation == self.camera._stream_generation:
                self.retry = self.retry is not False
        except Exception:  # pylint: disable=broad-except
            # other exceptions, log the error
            _LOGGER.debug("P2P stream relay stopped after an unexpected error")
            if generation == self.camera._stream_generation:
                self.retry = False

        _LOGGER.debug(f"write_bytes {queue_name} - ended with {self.retry}")

    async def _create_stream_on_go2rtc(self, *, require_registration=False):
        parameters = {"name": str(self.camera.serial_no)}
        url = GO2RTC_API_URL.format(
            self.camera.config.rtsp_server_address, GO2RTC_API_PORT
        )
        url = f"{url}s"
        async with aiohttp.ClientSession() as session:
            async with session.delete(url, params=parameters) as response:
                _LOGGER.debug("go2rtc delete response status %s", response.status)

        parameters = {
            "name": str(self.camera.serial_no),
            "src": "tcp://127.0.0.1:65535",
        }
        url = GO2RTC_API_URL.format(
            self.camera.config.rtsp_server_address, GO2RTC_API_PORT
        )
        url = f"{url}s"
        async with aiohttp.ClientSession() as session:
            async with session.put(url, params=parameters) as response:
                _LOGGER.debug("go2rtc create response status %s", response.status)
                if require_registration:
                    response.raise_for_status()

    def _run(self, queue, name, generation):
        asyncio.run(self.write_bytes(queue, name, generation))

    async def wait_for_video(self, generation, configured, relay_task, *, timeout=8):
        """Wait for the current push producer to advertise usable video."""
        url = GO2RTC_API_URL.format(
            self.camera.config.rtsp_server_address, GO2RTC_API_PORT
        ) + "s"
        try:
            async with asyncio.timeout(timeout):
                async with aiohttp.ClientSession() as session:
                    while (
                        generation == self.camera._stream_generation
                        and self.camera.stream_future is relay_task
                        and not relay_task.done()
                        and self.camera.is_streaming
                    ):
                        if configured.is_set():
                            async with session.get(
                                url, params={"src": self.camera.serial_no},
                                timeout=aiohttp.ClientTimeout(total=1),
                            ) as response:
                                if response.status == 200:
                                    status = await response.json()
                                    producers = status.get("producers") if isinstance(status, dict) else None
                                    if isinstance(producers, list) and any(
                                        isinstance(producer, dict)
                                        and producer.get("format_name") in ("h264", "hevc")
                                        and producer.get("medias")
                                        for producer in producers
                                    ):
                                        return (
                                            generation == self.camera._stream_generation
                                            and self.camera.stream_future is relay_task
                                            and not relay_task.done()
                                            and self.camera.is_streaming
                                        )
                        await asyncio.sleep(0.2)
        except (TimeoutError, aiohttp.ClientError, ValueError):
            return False
        return False

    async def start(self, configured=None):
        """start streaming thread"""
        # send API command to go2rtc to create a new stream
        generation = self.camera._stream_generation
        self.retry = None
        if configured is None:
            await self._create_stream_on_go2rtc()
        else:
            try:
                async with asyncio.timeout(5):
                    await self._create_stream_on_go2rtc(require_registration=True)
            except (TimeoutError, aiohttp.ClientError):
                if generation == self.camera._stream_generation:
                    self.retry = False
                return
            configured.set()
        await asyncio.gather(
            # asyncio.to_thread(self._run, self.camera.audio_queue, "audio"),
            asyncio.to_thread(self._run, self.camera.video_queue, "video", generation)
        )
