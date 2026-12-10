import asyncio
import importlib.util
import os
import shutil
import subprocess
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image


MODULE = Path(__file__).resolve().parents[1] / "custom_components/eufy_security/eufy_security_api/owned_preview.py"
SPEC = importlib.util.spec_from_file_location("owned_preview_encoder", MODULE)
preview = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preview)
FFMPEG = os.environ.get("BAIAMONTE_TEST_FFMPEG") or shutil.which("ffmpeg")


@pytest.mark.parametrize(("codec", "encoder", "format_name"), [
    ("H264", "libx264", "h264"),
    ("H265", "libx265", "hevc"),
])
@pytest.mark.skipif(not FFMPEG, reason="FFmpeg not available")
def test_owner_encoder_streams_generated_video_before_eof(codec, encoder, format_name, monkeypatch):
    options = ["-x265-params", "pools=1:frame-threads=1:log-level=error"] if codec == "H265" else []
    video = subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-f", "lavfi",
         "-i", "testsrc2=s=160x96:r=15", "-frames:v", "24", "-an",
         "-c:v", encoder, "-threads", "1", "-preset", "ultrafast", "-tune", "zerolatency",
         "-g", "8", *options, "-f", format_name, "pipe:1"],
        check=True, capture_output=True, timeout=8,
    ).stdout

    async def exercise():
        source = preview.OwnedPreviewInput("a" * 32)
        for offset in range(0, len(video), 900):
            source.feed(video[offset:offset + 900], codec)
        assert not source.closed
        spawned = []
        create = asyncio.create_subprocess_exec

        async def record(*args, **kwargs):
            process = await create(*args, **kwargs)
            spawned.append(process)
            return process

        monkeypatch.setattr(preview.asyncio, "create_subprocess_exec", record)
        frames = []
        async with asyncio.timeout(8), preview.open_owned_mjpeg(FFMPEG, source) as reader:
            for _ in range(2):
                assert await reader.readline() == f"--{preview.BOUNDARY}\r\n".encode()
                assert await reader.readline() == b"Content-type: image/jpeg\r\n"
                length = int((await reader.readline()).split(b":")[1])
                assert await reader.readline() == b"\r\n"
                image = await reader.readexactly(length)
                with Image.open(BytesIO(image)) as decoded:
                    decoded.load()
                    assert decoded.size == (160, 96)
                assert await reader.readline() == b"\r\n"
                frames.append(image)
            assert frames[0] != frames[1]
            assert not source.closed
        assert len(spawned) == 1 and spawned[0].returncode is not None

    asyncio.run(exercise())


def test_owner_input_bounds_and_codec_change_close_and_clear_queue(monkeypatch):
    async def exercise():
        monkeypatch.setattr(preview, "MAX_INPUT_BYTES", 5)
        source = preview.OwnedPreviewInput("a" * 32)
        source.feed([1, 2, 3], "H264")
        assert await source.read() == b"\x01\x02\x03"
        source.feed([1, 2, 3], "H264")
        source.feed([4, 5, 6], "H264")
        assert source.closed and await source.read() is None

        source = preview.OwnedPreviewInput("b" * 32)
        source.feed([1], "H264")
        source.feed([2], "H265")
        assert source.closed and await source.read() is None

        source = preview.OwnedPreviewInput("c" * 32)
        blocked = asyncio.create_task(source.read())
        source.close()
        assert await asyncio.wait_for(blocked, 1) is None

    asyncio.run(exercise())


@pytest.mark.parametrize("stage", ["spawn", "read"])
@pytest.mark.skipif(not FFMPEG, reason="FFmpeg not available")
def test_cancelling_a_waiting_owned_reader_reaps_ffmpeg(monkeypatch, stage):
    async def exercise():
        source = preview.OwnedPreviewInput("a" * 32)
        source.feed([0, 0, 0, 1, 0x67], "H264")
        waiting = asyncio.Event()
        release_spawn = asyncio.Event()
        spawned = []
        create = asyncio.create_subprocess_exec

        async def record(*args, **kwargs):
            process = await create(*args, **kwargs)
            spawned.append(process)
            if stage == "spawn":
                waiting.set()
                await release_spawn.wait()
            return process

        monkeypatch.setattr(preview.asyncio, "create_subprocess_exec", record)

        async def wait_for_output():
            async with preview.open_owned_mjpeg(FFMPEG, source) as reader:
                waiting.set()
                await reader.read(1)

        pending = asyncio.create_task(wait_for_output())
        await asyncio.wait_for(waiting.wait(), 2)
        pending.cancel()
        await asyncio.sleep(0)
        release_spawn.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(pending, 3)
        assert len(spawned) == 1 and spawned[0].returncode is not None

    asyncio.run(exercise())
