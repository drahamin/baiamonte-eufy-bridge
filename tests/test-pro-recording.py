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
    b=mod.RecordingBuffer();b.add(bytes(header)+body,4)
    assert not b.video
    b.add(packet(command=1302,data=body),4)
    assert not b.video


def test_unknown_initial_video_layout_cannot_be_silently_dropped():
    with pytest.raises(ValueError):
        mod.RecordingBuffer().add(packet(command=1302,data=b'unknown encoded video'),4)


def recording_recovery_functions(**extra):
    import ast
    import asyncio
    helper=ROOT/'eufy-mega-ws/pro-events/pro_event_helper.py'
    tree=ast.parse(helper.read_text())
    names={'RecordingConnectionUnavailable','RecordingDtlsUnavailable','recording_deadline_error',
           'wait_for_recording','run_recording_with_recovery'}
    nodes=[n for n in tree.body if isinstance(n,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)) and n.name in names]
    from contextvars import ContextVar
    ns={'asyncio':asyncio,'os':__import__('os'),'log':lambda text:None,
        '_pro_dtls12':ContextVar('recording_dtls12_fixture', default=False),**extra}
    exec(compile(ast.Module(body=nodes,type_ignores=[]),str(helper),'exec'),ns)
    return ns


def test_unopened_recording_connection_has_a_25_second_startup_budget():
    import asyncio
    from types import SimpleNamespace
    waits=[]
    async def sleep(seconds):waits.append(seconds)
    ns=recording_recovery_functions(asyncio=SimpleNamespace(sleep=sleep))
    collector=SimpleNamespace(start_sent=False,error=None,done=asyncio.Event())
    asyncio.run(ns['wait_for_recording'](collector))
    assert sum(waits)==25 and collector.done.is_set()
    assert isinstance(collector.error,ns['RecordingConnectionUnavailable'])


@pytest.mark.parametrize("command_opens", [True, False])
def test_saved_playback_allows_only_eight_seconds_after_ice_connected(command_opens):
    import asyncio
    from types import SimpleNamespace

    sleeps = []
    collector = SimpleNamespace(start_sent=False, error=None, done=asyncio.Event())

    async def sleep(seconds):
        sleeps.append(seconds)
        if command_opens and len(sleeps) == 104:
            collector.start_sent = True
            collector.done.set()

    ns = recording_recovery_functions(asyncio=SimpleNamespace(sleep=sleep))
    asyncio.run(ns["wait_for_recording"](collector, lambda: True))
    assert sum(sleeps) == (26 if command_opens else 33)
    if command_opens:
        assert collector.error is None
    else:
        assert collector.startup_deadline_hit
        assert isinstance(collector.error, ns["RecordingConnectionUnavailable"])


@pytest.mark.parametrize("client_role", [False, True])
def test_saved_playback_dtls_deadline_selects_gathered_answer_recovery(client_role):
    import asyncio
    from types import SimpleNamespace

    waits = []

    async def sleep(seconds):
        waits.append(seconds)

    ns = recording_recovery_functions(asyncio=SimpleNamespace(sleep=sleep))
    collector = SimpleNamespace(start_sent=False, error=None, done=asyncio.Event())
    counts = dict(dtls_fingerprint_rejected=0, dtls_connecting=1, dtls_role_client=int(client_role))
    asyncio.run(ns["wait_for_recording"](
        collector, lambda: True, lambda: ns["recording_deadline_error"](True, counts),
    ))
    assert sum(waits) == 33
    assert collector.startup_deadline_hit
    assert isinstance(collector.error, ns["RecordingDtlsUnavailable"])
    assert collector.error.retry_dtls12 is client_role


def test_recording_deadline_never_retries_a_rejected_fingerprint():
    ns = recording_recovery_functions()
    counts = dict(dtls_fingerprint_rejected=1, dtls_connecting=1, dtls_role_client=1)
    error = ns["recording_deadline_error"](True, counts)
    assert type(error) is RuntimeError
    assert "fingerprint mismatch" in str(error)


def test_connection_retry_happens_after_cleanup_and_only_once(monkeypatch):
    monkeypatch.setenv('BAIAMONTE_PRO_SIGNALING_MODE', 'scall')
    import asyncio
    calls=[]
    ns=recording_recovery_functions()
    async def sleep(_):pass
    async def run(config, *, signalling_mode):
        assert signalling_mode == ('scall' if not calls else 'call')
        assert config.get('_recordingTcpRelay', False) is bool(calls)
        calls.append('attempt')
        if calls.count('attempt')==1:
            calls.append('closed-owned-peer')
            raise ns['RecordingConnectionUnavailable']('closed before dispatch')
        assert calls==['attempt','closed-owned-peer','attempt']
        return {'data':{'clip':'synthetic'},'liveStreamsStarted':0}
    ns['run']=run
    from types import SimpleNamespace
    ns['asyncio']=SimpleNamespace(sleep=sleep)
    result=asyncio.run(ns['run_recording_with_recovery']({}))
    assert result['recordingConnectionRetries']==1 and result['liveStreamsStarted']==0
    calls.clear()
    async def always_closed(_, **kwargs):
        calls.append('attempt')
        raise ns['RecordingConnectionUnavailable']('closed before dispatch')
    ns['run']=always_closed
    with pytest.raises(ns['RecordingConnectionUnavailable']):asyncio.run(ns['run_recording_with_recovery']({}))
    assert calls==['attempt','attempt']


@pytest.mark.parametrize("retry_dtls12", [False, True])
def test_dtls_failure_retries_the_connected_ice_route_with_gathered_answer(monkeypatch, retry_dtls12):
    import asyncio
    from types import SimpleNamespace

    monkeypatch.setenv("BAIAMONTE_PRO_SIGNALING_MODE", "scall")
    calls = []
    ns = recording_recovery_functions()

    async def run(config, *, signalling_mode):
        calls.append((config, signalling_mode, ns["_pro_dtls12"].get()))
        if len(calls) == 1:
            raise ns["RecordingDtlsUnavailable"]("closed before dispatch", retry_dtls12=retry_dtls12)
        return {"data": {"clip": "fixture"}}

    async def sleep(seconds):
        assert seconds == 1

    ns.update(run=run, asyncio=SimpleNamespace(sleep=sleep))
    result = asyncio.run(ns["run_recording_with_recovery"]({}))
    assert calls == [({}, "scall", False), ({"_recordingGatheredAnswer": True}, "scall", retry_dtls12)]
    assert not ns["_pro_dtls12"].get()
    assert result["recordingConnectionRetries"] == 1


@pytest.mark.parametrize('reason',['refused playback','authentication denied','partial transfer'])
def test_admitted_refused_or_auth_failed_playback_is_never_retried(reason):
    import asyncio
    calls=[]
    async def run(_, **kwargs):calls.append('attempt');raise RuntimeError(reason)
    ns=recording_recovery_functions(run=run)
    with pytest.raises(RuntimeError,match=reason):asyncio.run(ns['run_recording_with_recovery']({}))
    assert calls==['attempt']


@pytest.mark.parametrize('duration,frames',[(None,4),(300,None),(True,4),(300,True),(0,4),(120001,4),(300,1),(300,3601)])
def test_retained_completion_bounds_must_be_valid(duration,frames):
    with pytest.raises(ValueError):mod.RecordingBuffer(duration_ms=duration,expected_frames=frames)


def test_complete_retained_frame_count_and_timing_can_finish_without_a_notification():
    b=mod.RecordingBuffer(duration_ms=300,expected_frames=4)
    b.add(packet(pts=1000),4);b.add(packet(pts=1100),4)
    assert not b.metadata_complete()
    with pytest.raises(ValueError):b.mark_metadata_complete()
    b.add(packet(pts=1200),4);b.add(packet(pts=1300),4)
    b.mark_metadata_complete()
    assert b.result(42,7)['recording']['packets']==4


@pytest.mark.parametrize(
    ("frames", "span", "gap", "complete"),
    [(170, 11414, 0, True), (170, 11414, 217, True),
     (169, 11414, 217, False), (170, 11300, 217, False), (170, 11414, 300, False)],
)
def test_small_catalog_frame_overcount_requires_complete_continuous_timing(frames, span, gap, complete):
    buffer = mod.RecordingBuffer(duration_ms=11481, expected_frames=172)
    for position in range(frames):
        elapsed = round(position * span / (frames - 1))
        if position and gap:
            elapsed = gap + round((position - 1) * (span - gap) / (frames - 2))
        buffer.add(packet(pts=1000 + elapsed), 4)
    assert buffer.metadata_complete() is complete
    if complete:
        buffer.mark_metadata_complete()
        assert buffer.metadata_count_tolerance


def test_back_patio_frame_gap_is_incomplete_even_with_the_expected_span():
    buffer = mod.RecordingBuffer(duration_ms=15980, expected_frames=239)
    timestamps = [0] + [2672 + round(i * (15972 - 2672) / 133) for i in range(134)]
    for timestamp in timestamps:
        buffer.add(packet(pts=1000 + timestamp), 4)

    assert len(buffer.frame_timestamps) == 135
    assert buffer.max_timestamp_gap_ms == 2672
    assert not buffer.metadata_complete()
    with pytest.raises(ValueError):
        buffer.mark_metadata_complete()


def test_time_alone_or_frame_count_alone_cannot_complete_a_clip():
    b=mod.RecordingBuffer(duration_ms=1000,expected_frames=16)
    b.add(packet(pts=1000),4);b.add(packet(pts=2000),4)
    assert not b.metadata_complete()
    for _ in range(14):b.add(packet(pts=2000),4)
    assert not b.metadata_complete()  # Repeated packets cannot fabricate frames.
    c=mod.RecordingBuffer(duration_ms=1000,expected_frames=16)
    for i in range(16):c.add(packet(pts=1000+i),4)
    assert not c.metadata_complete()


def test_real_synthetic_video_must_decode_all_declared_frames():
    raw=(ROOT/'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()
    assert mod.validate_recording(raw,'hevc',3,3)==3
    with pytest.raises(ValueError):mod.validate_recording(raw,'hevc',20,20)
    with pytest.raises(ValueError):mod.validate_recording(b'not a video','hevc',2,2)


def coordinator_method(name, **extra):
    import ast
    import asyncio
    helper=ROOT/'custom_components/eufy_security/coordinator.py'
    tree=ast.parse(helper.read_text())
    node=next(n for n in ast.walk(tree) if isinstance(n,(ast.AsyncFunctionDef,ast.FunctionDef)) and n.name==name)
    evidence_spec = importlib.util.spec_from_file_location("recording_evidence", ROOT/'custom_components/eufy_security/evidence.py')
    evidence = importlib.util.module_from_spec(evidence_spec)
    evidence_spec.loader.exec_module(evidence)
    ns={'asyncio':asyncio,'aic_recording_bounds':evidence.aic_recording_bounds,**extra}
    exec(compile(ast.Module(body=[node],type_ignores=[]),str(helper),'exec'),ns)
    return ns[name]


def test_concurrent_recording_readers_share_one_bound_transfer():
    import asyncio
    from types import SimpleNamespace
    downloads=[]
    async def exercise():
        async def download(path,cipher):
            downloads.append((path,cipher))
            await asyncio.sleep(0)
            return {'video':b'video','audio':b'','metadata':{}}
        async def remux(*args):await asyncio.sleep(0);return b'mp4'
        camera=SimpleNamespace(properties={'stationSerialNumber':'owned-station'},download_recording=download)
        history={'write_status':1,'record_id':42,'start_utc':1000,'end_utc':27391,'frame_num':397}
        fake=SimpleNamespace(_evidence_video_cache={},_evidence=lambda _:('aic',{'device_sn':'owned-camera','history':history}),
            devices={'owned-camera':camera},stations={'owned-station':SimpleNamespace(model='T9000')},
            _pro_evidence_lock=asyncio.Lock(),_remux_recording=remux)
        read=coordinator_method('evidence_video')
        assert await asyncio.gather(read(fake,'event'),read(fake,'event'))==[b'mp4',b'mp4']
    asyncio.run(exercise())
    assert downloads==[('pro-recording:42:26391:397',None)]


def test_cached_read_uses_only_the_exact_remuxed_event():
    from types import SimpleNamespace

    get_cached = coordinator_method("cached_evidence_video")
    coordinator = SimpleNamespace(_evidence_video_cache={"saved-event": b"validated-mp4"})
    assert get_cached(coordinator, "saved-event") == b"validated-mp4"
    with pytest.raises(KeyError):
        get_cached(coordinator, "other-event")


@pytest.mark.parametrize('frames',[True,None,1,3601])
def test_missing_or_forged_retained_frame_bounds_never_reach_the_camera(frames):
    import asyncio
    from types import SimpleNamespace
    downloads=[]
    async def download(*args):downloads.append(args)
    history={'write_status':1,'record_id':42,'start_utc':1000,'end_utc':27391,'frame_num':frames}
    camera=SimpleNamespace(properties={'stationSerialNumber':'owned-station'},download_recording=download)
    fake=SimpleNamespace(_evidence_video_cache={},_evidence=lambda _:('aic',{'device_sn':'owned-camera','history':history}),
        devices={'owned-camera':camera},stations={'owned-station':SimpleNamespace(model='T9000')})
    with pytest.raises(ValueError):asyncio.run(coordinator_method('evidence_video')(fake,'event'))
    assert downloads==[]


def test_real_hevc_remux_is_decodable_and_tagged_for_apple_playback(tmp_path):
    import asyncio,io,os,shutil,tempfile
    import av
    from types import SimpleNamespace
    if shutil.which('ffmpeg') is None:pytest.skip('ffmpeg unavailable')
    raw=(ROOT/'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()
    fake=SimpleNamespace(hass=SimpleNamespace(config=SimpleNamespace(path=lambda *_:str(tmp_path))),
        _write_bytes=lambda path,data:Path(path).write_bytes(data),_read_bytes=lambda path:Path(path).read_bytes())
    remux=coordinator_method('_remux_recording',os=os,shutil=shutil,tempfile=tempfile)
    result=asyncio.run(remux(fake,raw,b'',{'videoCodec':'H265','videoFPS':15}))
    with av.open(io.BytesIO(result)) as container:
        assert container.streams.video[0].codec_context.codec_tag=='hvc1'
        assert sum(1 for _ in container.decode(video=0))==3
    assert result.index(b'moov')<result.index(b'mdat')
    assert not list(tmp_path.iterdir())


def test_retained_completion_drains_trailing_frame_then_stops_only_owned_playback():
    import ast,asyncio,json
    from types import SimpleNamespace
    helper=ROOT/'eufy-mega-ws/pro-events/pro_event_helper.py'
    node=next(n for n in ast.parse(helper.read_text()).body if isinstance(n,ast.ClassDef) and n.name=='RecordingCollector')
    sent=[]
    class Parent:
        def __init__(self,config,oracle):self.oracle=oracle;self.done=asyncio.Event();self.error=None
        def next_segment(self):return 7
    async def exercise():
        async def sleep(_):await asyncio.sleep(0)
        ns={'EventCollector':Parent,'recording_protocol':lambda:mod,'struct':struct,'log':lambda text:None,
            'asyncio':SimpleNamespace(sleep=sleep,create_task=asyncio.create_task)}
        exec(compile(ast.Module(body=[node],type_ignores=[]),str(helper),'exec'),ns)
        c=ns['RecordingCollector']({'recordId':42,'cameraChannel':7,'durationMs':300,'expectedFrames':4},SimpleNamespace(send=sent.append))
        c.start_sent=c.start_accepted=True
        for pts in [1000,1100,1200,1300]:await c.add_media(packet(pts=pts),4)
        await c.metadata_finish_task
        assert c.done.is_set() and c.buffer.complete and c.buffer.packets==4 and c.stop_sent
    asyncio.run(exercise())
    assert len(sent)==1
    assert json.loads(sent[0][16:])=={'commandType':6001,'data':{'cmd':3,'play_speed':1,'play_type':1,'record_id':42}}


def test_original_frame_packet_boundaries_decode_and_flush_delayed_video():
    import av
    raw = (ROOT/'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()
    parser = av.CodecContext.create('hevc', 'r')
    packets = parser.parse(raw) + parser.parse(b'')
    assert b''.join(bytes(packet) for packet in packets) == raw
    assert mod.validate_recording(raw, 'hevc', 3, 3, packet_sizes=[len(bytes(p)) for p in packets]) == 3
    assert mod.nal_counts(raw, 'hevc')['nal_sps'] > 0
    with pytest.raises(mod.RecordingDecodeError) as failure:
        mod.validate_recording(raw, 'hevc', 3, 3, packet_sizes=[1])
    assert failure.value.code == 5 and failure.value.decoded == 0


def test_app_frame_progress_accepts_doorbell_video_shorter_than_event_window():
    buffer = mod.RecordingBuffer(duration_ms=17267, expected_frames=249)
    for index in range(247):
        buffer.add(packet(pts=1000 + round(index * 16534 / 246)), 4)
    assert buffer.metadata_complete()
    buffer.mark_metadata_complete()
    assert buffer.result(42, 7)['recording']['durationSeconds'] == 16.534
    insufficient = mod.RecordingBuffer(duration_ms=17267, expected_frames=249)
    for index in range(246):
        insufficient.add(packet(pts=1000 + index * 67), 4)
    assert not insufficient.metadata_complete()


@pytest.mark.parametrize('changes,available', [({},True),({'write_status':0},False),({'write_status':True},False),({'record_id':True},False),({'frame_num':None},False),({'frame_num':3601},False),({'end_utc':999999},False)])
def test_only_finalized_bounded_recordings_advertise_video_without_a_guessed_path(changes, available):
    spec = importlib.util.spec_from_file_location('bounded_evidence', ROOT/'custom_components/eufy_security/evidence.py')
    evidence = importlib.util.module_from_spec(spec);spec.loader.exec_module(evidence)
    history = {'write_status':1,'record_id':42,'start_utc':1000,'end_utc':27391,'frame_num':397,**changes}
    assert evidence.normalize_aic_event({'history':history})['has_video'] is available
