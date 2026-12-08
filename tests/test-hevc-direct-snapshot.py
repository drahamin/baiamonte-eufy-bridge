"""Real HEVC bytes, bounded memory, lifecycle and relay isolation."""
import ast
import asyncio
import importlib.util
from collections import deque
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'custom_components/eufy_security/eufy_security_api'
spec = importlib.util.spec_from_file_location('hevc_snapshot_test', SOURCE / 'hevc_snapshot.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
HevcSnapshot = module.HevcSnapshot


def test_real_fragmented_annex_b_decodes_without_rtsp_probe():
    async def exercise():
        capture = HevcSnapshot()
        raw = (ROOT / 'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()
        # A following access unit lets the parser close the first one; fragments
        # deliberately cross NAL boundaries as the transport can do.
        stream = raw + raw
        for start in range(0, len(stream), 1024):
            capture.feed(stream[start:start+1024])
        image = await capture.image(timeout=2)
        assert image.startswith(b'\xff\xd8\xff')
        with Image.open(BytesIO(image)) as decoded:
            assert decoded.size == (64, 48)
        capture.close()
        capture.feed(raw)
        assert capture._queued_bytes == 0
        assert capture._queue.qsize() == 1
    asyncio.run(exercise())


def test_unknown_corrupt_or_silent_input_never_creates_an_image():
    async def exercise():
        capture = HevcSnapshot()
        capture.feed(b'not-hevc')
        assert await capture.image(timeout=.02) is None
        capture.close()
        assert await capture.image(timeout=.02) is None
    asyncio.run(exercise())


def test_overflow_releases_queued_bytes_and_returns_immediately():
    async def exercise():
        capture = HevcSnapshot()
        capture.feed(b'x' * (2 * 1024 * 1024 + 1))
        assert capture._queued_bytes == 0
        assert await capture.image(timeout=.1) is None
        other = HevcSnapshot()
        for _ in range(module.MAX_QUEUE_PACKETS + 1):
            other.feed(b'x' * 100)
        assert other._queued_bytes == 0
        assert await other.image(timeout=.1) is None
    asyncio.run(exercise())


def test_transport_copy_does_not_consume_the_existing_viewer_queue():
    tree = ast.parse((SOURCE / 'camera.py').read_text())
    node = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == '_handle_livestream_video_data_received')
    ns = {'StreamStatus': SimpleNamespace(IDLE='idle'), 'Event': object}
    exec(compile(ast.Module(body=[node], type_ignores=[]), 'camera.py', 'exec'), ns)
    async def exercise():
        capture = HevcSnapshot()
        camera = SimpleNamespace(stream_status='streaming', video_queue=deque(), _snapshot_capture=capture)
        await ns[node.name](camera, SimpleNamespace(data={'buffer': {'data': [0,0,1,2,3]}}))
        assert camera.video_queue.popleft() == bytearray([0,0,1,2,3])
        assert capture._queued_bytes == 5
        capture.close()
        camera._snapshot_capture = None
        await ns[node.name](camera, SimpleNamespace(data={'buffer': {'data': [4,5,6]}}))
        assert camera.video_queue.popleft() == bytearray([4,5,6])
        assert capture._queued_bytes == 0
    asyncio.run(exercise())


def test_decoder_rejects_pixel_allocations_above_its_native_limit(monkeypatch):
    monkeypatch.setattr(module, 'MAX_DECODE_PIXELS', 1)
    async def exercise():
        capture = HevcSnapshot()
        raw = (ROOT / 'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()
        capture.feed(raw + raw)
        assert await capture.image(timeout=.03) is None
        capture.close()
    asyncio.run(exercise())


def test_parser_input_budget_cannot_be_reused_by_draining_queue(monkeypatch):
    async def exercise():
        capture = HevcSnapshot()
        chunks = []
        def parse_fragment(data):
            chunks.append(len(data))
            # Feed another incomplete access unit after the queue was drained.
            capture.feed(b'x' * (2 * 1024 * 1024))
            return None
        monkeypatch.setattr(capture, '_decode', parse_fragment)
        capture.feed(b'x' * (2 * 1024 * 1024))
        assert await capture.image(timeout=1) is None
        assert sum(chunks) == module.MAX_INPUT_BYTES
        assert capture._closed
        assert capture._queued_bytes == 0
        capture.feed(b'x')
        assert capture._input_bytes == module.MAX_INPUT_BYTES
    asyncio.run(exercise())


def test_h264_metadata_decodes_real_original_stream_without_a_relay():
    import av
    from fractions import Fraction
    encoder = av.CodecContext.create('libx264', 'w')
    encoder.width, encoder.height = 64, 48
    encoder.pix_fmt = 'yuv420p'
    encoder.time_base = Fraction(1, 1)
    encoder.options = {'preset':'ultrafast', 'tune':'zerolatency'}
    frame = av.VideoFrame.from_image(Image.new('RGB', (64,48), 'red'))
    frame.pts = 0
    raw = b''.join(bytes(packet) for packet in [*encoder.encode(frame), *encoder.encode(None)])
    async def exercise():
        capture = module.VideoSnapshot()
        capture.feed(raw)  # Missing codec must not guess a parser.
        assert capture._input_bytes == 0
        capture.feed(raw + raw, 'H264')
        image = await capture.image(timeout=2)
        assert capture.codec == 'h264'
        with Image.open(BytesIO(image)) as decoded:
            assert decoded.size == (64,48)
            red, green, blue = decoded.getpixel((32,24))
            assert red > 200 and green < 40 and blue < 40
        capture.close()
    asyncio.run(exercise())


def test_hevc_metadata_and_codec_switches_are_bounded():
    async def exercise():
        capture = module.VideoSnapshot()
        raw = (ROOT / 'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()
        capture.feed(raw, {'not':'a codec'})
        capture.feed(raw, 'UNKNOWN')
        assert capture._input_bytes == 0
        capture.feed(raw + raw, 'H265')
        assert await capture.image(timeout=2)
        capture.feed(raw, 'H264')
        assert capture._closed and capture._queued_bytes == 0
    asyncio.run(exercise())


def test_real_h264_startup_burst_survives_more_than_32_fragments():
    """Initial frames can arrive before the snapshot consumer starts draining."""
    import av
    from fractions import Fraction
    encoder = av.CodecContext.create('libx264', 'w')
    encoder.width, encoder.height = 1280, 720
    encoder.pix_fmt = 'yuv420p'
    encoder.time_base = Fraction(1, 1)
    encoder.options = {'preset': 'ultrafast', 'tune': 'zerolatency', 'crf': '20'}
    frame = av.VideoFrame.from_image(Image.effect_noise((1280,720), 100).convert('RGB'))
    frame.pts = 0
    raw = b''.join(bytes(packet) for packet in [*encoder.encode(frame), *encoder.encode(None)])
    stream = raw + raw
    step = (len(stream) + 127) // 128
    chunks = [stream[i:i+step] for i in range(0, len(stream), step)]
    assert 32 < len(chunks) <= 128 and len(stream) < module.MAX_INPUT_BYTES
    async def exercise():
        capture = module.VideoSnapshot()
        for chunk in chunks:
            capture.feed(chunk, 'H264')
        assert not capture._closed
        assert capture._queued_bytes == len(stream)
        image = await capture.image(timeout=3)
        assert image and image.startswith(b'\xff\xd8\xff')
        with Image.open(BytesIO(image)) as decoded:
            assert decoded.size == (1280,720)
        capture.close()
        assert capture._queued_bytes == 0
    asyncio.run(exercise())

def test_one_complete_access_unit_flushes_without_a_following_frame():
    async def exercise():
        capture=HevcSnapshot()
        capture.feed((ROOT/'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes())
        image=await capture.image(timeout=.05)
        assert image and image.startswith(b"\xff\xd8")
        capture.close()
    asyncio.run(exercise())


def test_more_than_120_small_fragments_can_finish_one_frame():
    async def exercise():
        capture=HevcSnapshot()
        raw=(ROOT/'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()*2
        chunks=[raw[i:i+8] for i in range(0,len(raw),8)]
        async def producer():
            for chunk in chunks:
                capture.feed(chunk)
                await asyncio.sleep(.0001)
        task=asyncio.create_task(producer())
        image=await capture.image(timeout=2)
        await task
        assert image and capture._input_bytes<=module.MAX_INPUT_BYTES
        capture.close()
    asyncio.run(exercise())
