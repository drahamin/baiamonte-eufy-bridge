"""Independent app-wire vectors and failure boundaries for Pro stored recordings."""
import importlib.util
import struct
from pathlib import Path
import pytest
ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("pro_recording", ROOT / "eufy-mega-ws/pro-events/pro_recording.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

def packet(*, pts=1000, channel=7, codec=0, version=1, sealed=0, width=1920, height=1080, command=1300, stream=10, data=b"\0\0\0\1\x65abc"):
    body = bytearray(22)
    struct.pack_into("<I", body, 0, len(data))
    body[5] = codec
    struct.pack_into("<HHQ", body, 10, width, height, pts)
    if command not in {1300,1302}:body = bytearray();data = b""
    head = bytearray(16);head[:4] = b"XZYH"
    struct.pack_into("<HI", head, 4, command, len(body)+len(data))
    head[10],head[12],head[13],head[14] = version,channel,sealed,stream
    return bytes(head+body+data)

def test_app_record_playback_start_and_stop_vectors():
    assert mod.recording_payload(2026120900042) == {"cmd":0,"play_speed":1,"play_type":1,"record_id":2026120900042}
    assert mod.recording_payload(2026120900042,stop=True) == {"cmd":3,"play_speed":1,"play_type":1,"record_id":2026120900042}

@pytest.mark.parametrize("value",[True,False,0,-1,"42",2**53,None,4.5])
def test_untrusted_record_identifiers_rejected(value):
    with pytest.raises(ValueError):mod.recording_payload(value)

def test_stored_playback_requires_end_and_dated_sequence():
    buffer=mod.RecordingBuffer()
    buffer.add(packet(pts=1000),4)
    buffer.add(packet(pts=1100),4)
    with pytest.raises(RuntimeError):buffer.result(42,7)
    buffer.add(packet(command=1303),4)
    clip=buffer.result(42,7)["recording"]
    assert clip["recordId"]==42 and clip["cameraChannel"]==7
    assert clip["durationSeconds"]==0.1 and clip["packets"]==2 and clip["fps"]==10

@pytest.mark.parametrize("changes",[{"codec":3},{"version":9},{"sealed":1},{"width":0},{"width":4097},{"height":8192}])
def test_encrypted_or_unknown_or_oversized_media_is_never_a_video(changes):
    with pytest.raises(ValueError):mod.RecordingBuffer().add(packet(**changes),4)

def test_interleaved_camera_packets_are_rejected():
    b=mod.RecordingBuffer();b.add(packet(channel=7),4)
    with pytest.raises(ValueError):b.add(packet(channel=8,pts=1100),4)

def test_regressing_frame_time_rejected():
    b=mod.RecordingBuffer();b.add(packet(pts=1000),4)
    with pytest.raises(ValueError):b.add(packet(pts=900),4)

def test_foreign_finish_does_not_complete_recording():
    b=mod.RecordingBuffer();b.add(packet(),4);b.add(packet(pts=1100),4)
    b.add(packet(command=1303,stream=11),4)
    assert not b.complete

def test_frame_size_cannot_read_past_declared_payload():
    p=bytearray(packet());struct.pack_into("<I",p,16,999999)
    with pytest.raises(ValueError):mod.RecordingBuffer().add(bytes(p),4)

def test_byte_budget_is_enforced_before_extending():
    b=mod.RecordingBuffer();b.video=bytearray(mod.MAX_RECORDING_BYTES)
    with pytest.raises(ValueError):b.add(packet(),4)
    assert len(b.video)==mod.MAX_RECORDING_BYTES

def test_live_link_cannot_become_a_recording():
    b=mod.RecordingBuffer()
    for link in [2,5,7]:b.add(packet(),link)
    assert not b.video


def test_native_playback_session_flag_is_not_camera_channel():
    import json
    start = mod.recording_command(42, 7, 1)
    assert start[:4] == b"XZYH"
    assert struct.unpack_from('<HI', start, 4) == (1700, len(start)-16)
    assert start[10:16] == bytes([1, 1, 10, 0, 10, 0])
    assert json.loads(start[16:]) == {"commandType":6001, "data":{"cmd":0,"play_speed":1,"play_type":1,"record_id":42}}
    stop = mod.recording_command(42, 7, 2, stop=True)
    assert stop[10:16] == bytes([1, 2, 7, 0, 0, 0])
    assert json.loads(stop[16:])["data"]["cmd"] == 3


def test_refused_playback_reports_code_without_stopping_another_session():
    import ast
    import asyncio
    from types import SimpleNamespace
    helper = ROOT / 'eufy-mega-ws/pro-events/pro_event_helper.py'
    tree = ast.parse(helper.read_text())
    node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'RecordingCollector')
    class Parent:
        def __init__(self, config, oracle):
            self.oracle = oracle
            self.account_id = 'synthetic'
            self.done = asyncio.Event()
            self.error = None
        def next_segment(self):
            return 7
    namespace = {'EventCollector': Parent, 'recording_protocol': lambda: mod,
                 'struct': struct, 'log': lambda text: None}
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(helper), 'exec'), namespace)
    sent = []
    collector = namespace['RecordingCollector']({'recordId':42, 'cameraChannel':7}, SimpleNamespace(send=sent.append))
    collector.start_segment = 7
    packet = bytearray(20)
    struct.pack_into('<H', packet, 4, 1700)
    struct.pack_into('<i', packet, 16, -123)
    packet[11] = 6
    collector.add_ack(packet, 1)
    assert not collector.done.is_set() and not collector.start_refused
    packet[11] = 7
    collector.add_ack(packet, 1)
    assert collector.done.is_set() and collector.start_refused and collector.ack_error == 123
    collector.stop()
    assert sent == [] and not collector.stop_sent


@pytest.mark.parametrize("source,cached,expected_downloads", [("aic",False,0),("aic",True,1),("local",False,1)])
def test_normal_recognition_never_starts_experimental_pro_download(source,cached,expected_downloads):
    import ast
    import asyncio
    from types import SimpleNamespace
    helper = ROOT / 'custom_components/eufy_security/coordinator.py'
    tree = ast.parse(helper.read_text())
    cls = next(n for n in tree.body if isinstance(n,ast.ClassDef) and any(isinstance(v,ast.AsyncFunctionDef) and v.name=='evidence_recognition_image' for v in n.body))
    node = next(n for n in cls.body if isinstance(n,ast.AsyncFunctionDef) and n.name=='evidence_recognition_image')
    downloads = []
    async def thumbnail(_):return b'thumbnail', 'image/jpeg'
    async def video(_):downloads.append(True);return b'clip'
    async def still(_):return b'larger-frame'
    fake = SimpleNamespace(_evidence_recognition_image_cache={}, _evidence_records={'event':{'source':source}},
        _evidence_video_cache={'event':b'clip'} if cached else {}, evidence_thumbnail=thumbnail,
        evidence_video=video, _recording_still=still, _valid_snapshot=lambda image:bool(image))
    ns={'asyncio':asyncio,'snapshot_dimensions':lambda data: (640,360) if data==b'thumbnail' else (1920,1080)}
    exec(compile(ast.Module(body=[node],type_ignores=[]),str(helper),'exec'),ns)
    result=asyncio.run(ns['evidence_recognition_image'](fake,'event'))
    assert len(downloads)==expected_downloads
    assert result[0] == (b'larger-frame' if expected_downloads else b'thumbnail')


def test_file_download_end_cannot_finish_record_id_playback():
    b=mod.RecordingBuffer();b.add(packet(),4);b.add(packet(pts=1100),4)
    b.add(packet(command=1304),4)
    assert not b.complete
    b.add(packet(command=1303),2)
    assert not b.complete
    b.add(packet(command=1303,channel=255),4)
    assert b.complete


def test_preserve_declared_frame_rate_and_round_clock_jitter_fallback():
    for declared in [0,15]:
        b=mod.RecordingBuffer()
        for pts in [1000,1067]:
            p=bytearray(packet(pts=pts))
            struct.pack_into('<H',p,24,declared)
            b.add(bytes(p),4)
        b.add(packet(command=1303),4)
        # 1/0.067 is 14.925: truncating that to 14 stretches the saved clip.
        assert b.result(42,7)['recording']['fps']==15


def test_initial_1302_video_frame_is_not_lost_as_a_thumbnail():
    b=mod.RecordingBuffer()
    b.add(packet(command=1302,pts=1000),4)
    b.add(packet(pts=1100),4)
    b.add(packet(command=1303),4)
    assert b.result(42,7)['recording']['packets']==2


def test_image_bytes_without_a_media_header_are_never_video():
    body=b'\xff\xd8\xffjpg'
    header=bytearray(16);header[:4]=b'XZYH'
    struct.pack_into('<HI',header,4,1302,len(body))
    with pytest.raises(ValueError):mod.RecordingBuffer().add(bytes(header)+body,4)
