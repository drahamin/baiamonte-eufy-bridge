import asyncio
import importlib.util
import json
import shutil
from pathlib import Path
import pytest

ROOT=Path(__file__).parents[1]
PATH=ROOT/"eufy-mega-ws/pro-events/native_rtc.py"
spec=importlib.util.spec_from_file_location("native_adapter_test",PATH)
adapter=importlib.util.module_from_spec(spec);spec.loader.exec_module(adapter)

def test_owned_worker_closes_and_is_reaped(monkeypatch,tmp_path):
    if not shutil.which("node"): pytest.skip("Node runtime unavailable")
    worker=tmp_path/"worker.mjs"
    worker.write_text('import readline from "node:readline";const r=readline.createInterface({input:process.stdin});r.on("line",line=>{const m=JSON.parse(line);if(m.operation==="initialize")console.log(JSON.stringify({event:"ready"}));else if(m.operation==="close")process.exit(0);else console.log(JSON.stringify({event:"frame",link:1,data:Buffer.from("synthetic-frame").toString("base64")}));});')
    original=asyncio.create_subprocess_exec
    async def spawn(*args,**kwargs): return await original(args[0],str(worker),**kwargs)
    monkeypatch.setattr(adapter.asyncio,"create_subprocess_exec",spawn)
    async def exercise():
        oracle=adapter.NativeOracle({"accountId":"synthetic"})
        await oracle.start();assert oracle.ready.is_set()
        oracle.send(b"query");link,frame=await asyncio.wait_for(oracle.frames.get(),2)
        assert link==1 and frame==b"synthetic-frame"
        await oracle.close();assert oracle.process.returncode==0
        assert all(t.done() for t in oracle.tasks)
    asyncio.run(exercise())

def test_connect_failure_is_early_and_worker_is_reaped(monkeypatch,tmp_path):
    if not shutil.which("node"): pytest.skip("Node runtime unavailable")
    worker=tmp_path/"failure.mjs";worker.write_text('console.log(JSON.stringify({event:"failure",phase:"login"}));setInterval(()=>{},1000);')
    original=asyncio.create_subprocess_exec
    async def spawn(*args,**kwargs): return await original(args[0],str(worker),**kwargs)
    monkeypatch.setattr(adapter.asyncio,"create_subprocess_exec",spawn)
    async def exercise():
        oracle=adapter.NativeOracle({})
        try:
            with pytest.raises(RuntimeError,match="connection unavailable"):await asyncio.wait_for(oracle.start(),2)
        finally:await oracle.close()
        assert oracle.process.returncode is not None
    asyncio.run(exercise())

def test_native_fallback_and_explicit_mode(monkeypatch):
    import ast,os,sys
    from types import SimpleNamespace
    source=ROOT/"eufy-mega-ws/pro-events/pro_event_helper.py"
    tree=ast.parse(source.read_text());node=next(n for n in tree.body if isinstance(n,ast.AsyncFunctionDef) and n.name=="run_with_native")
    async def exercise():
        calls=[]
        async def native(c,h):calls.append("native");raise RuntimeError("not connected")
        async def web(c):calls.append("web");return {"ok":True}
        monkeypatch.setitem(sys.modules,"native_rtc",SimpleNamespace(run_native=native))
        ns={"Any":object,"os":os,"asyncio":asyncio,"log":lambda _:None,"run":web,"load_native_runner":lambda:native,"__name__":__name__}
        exec(compile(ast.Module(body=[node],type_ignores=[]),str(source),"exec"),ns)
        monkeypatch.setenv("BAIAMONTE_PRO_RTC_TRANSPORT","auto")
        assert await ns["run_with_native"]({"nativeRtc":{}})=={"ok":True,"transport":"web","transportMode":"auto","webFallbackUsed":True}
        assert calls==["web"];calls.clear()
        assert await ns["run_with_native"]({"nativeRtc":{"route":1}})=={"ok":True,"transport":"web","transportMode":"auto","webFallbackUsed":True}
        assert calls==["native","web"];calls.clear()
        assert await ns["run_with_native"]({"nativeRtc":{"route":1},"mode":"snapshot"})=={"ok":True}
        assert calls==["web"];calls.clear()
        monkeypatch.setenv("BAIAMONTE_PRO_RTC_TRANSPORT","native")
        with pytest.raises(RuntimeError):await ns["run_with_native"]({"nativeRtc":{"route":1}})
        assert calls==["native"]
    asyncio.run(exercise())

def test_loader_works_with_isolated_python():
    import subprocess,sys
    helper=ROOT/"eufy-mega-ws/pro-events/pro_event_helper.py"
    script="""import ast,sys
from pathlib import Path
p=Path(sys.argv[1]);node=next(n for n in ast.parse(p.read_text()).body if isinstance(n,ast.FunctionDef) and n.name=='load_native_runner')
ns={'__file__':str(p)}
exec(compile(ast.Module(body=[node],type_ignores=[]),str(p),'exec'),ns)
assert ns['load_native_runner']().__name__=='run_native'
"""
    result=subprocess.run([sys.executable,"-I","-c",script,str(helper)],capture_output=True,text=True,timeout=10)
    assert result.returncode==0,result.stderr


def test_native_success_is_tagged_and_never_opens_web(monkeypatch):
    import ast, os
    path=ROOT/"eufy-mega-ws/pro-events/pro_event_helper.py"
    node=next(n for n in ast.parse(path.read_text()).body if isinstance(n,ast.AsyncFunctionDef) and n.name=="run_with_native")
    async def native(config,helper):return {"data":{"record_list":[]}}
    async def web(config):raise AssertionError("native success must not open Web")
    scope={"Any":object,"os":os,"asyncio":asyncio,"log":lambda _:None,"run":web,"load_native_runner":lambda:native,"__name__":__name__}
    exec(compile(ast.Module(body=[node],type_ignores=[]),str(path),"exec"),scope)
    monkeypatch.setenv("BAIAMONTE_PRO_RTC_TRANSPORT","auto")
    result=asyncio.run(scope["run_with_native"]({"nativeRtc":{"route":1}}))
    assert result=={"data":{"record_list":[]},"transport":"native","transportMode":"auto","webFallbackUsed":False}


def test_native_live_retires_worker_as_soon_as_post_ice_failure_arrives(monkeypatch):
    class FailedLiveOracle:
        def __init__(self):
            self.failure = asyncio.Event()
            self.frames = asyncio.Queue()
            self.diagnostics = {"counts": {"pm_start_rejected": 1}}
            self.closed = False

        async def start(self):
            # The PM reply arrives after the ICE readiness handshake.
            asyncio.get_running_loop().call_soon(self.failure.set)

        async def close(self):
            self.closed = True

    async def exercise():
        oracle = FailedLiveOracle()
        monkeypatch.setattr(adapter, "NativeOracle", lambda config: oracle)
        logs = []

        class Helper:
            log = logs.append

        with pytest.raises(RuntimeError, match="no decodable live frame"):
            await asyncio.wait_for(adapter.run_native_live({"mode": "live"}, Helper), 1)
        assert oracle.closed
        assert '"pm_start_rejected":1' in logs[-1]
        assert '"live_decoded":0' in logs[-1]

    asyncio.run(exercise())


def test_native_live_opens_binary_pipe_only_after_a_decodable_frame(monkeypatch):
    import io
    import struct
    from types import SimpleNamespace

    import av

    output = io.BytesIO()
    monkeypatch.setattr(adapter, "sys", SimpleNamespace(stdout=SimpleNamespace(buffer=output)))
    publisher = adapter.NativeVideoOutput()
    assert not publisher.started and not output.getvalue()
    parser = av.CodecContext.create("hevc", "r")
    raw = (PATH.parent / "fixtures" / "pro-still.hevc").read_bytes()
    packets = [*parser.parse(raw), *parser.parse(b"")]
    for packet in packets:
        publisher.write("h265", bytes(packet))
    assert publisher.started
    assert output.getvalue()[:9] == struct.pack("<4sBHH", b"PRLV", 1, 64, 48)
    assert output.getvalue()[9:] == b"".join(map(bytes, packets))
    with pytest.raises(ValueError, match="changed codec"):
        publisher.write("h264", b"synthetic")


def test_native_worker_readiness_releases_queued_media(monkeypatch, tmp_path):
    import base64
    import io
    from types import SimpleNamespace

    import av

    if not shutil.which("node"):
        pytest.skip("Node runtime unavailable")
    parser = av.CodecContext.create("hevc", "r")
    raw = (PATH.parent / "fixtures" / "pro-still.hevc").read_bytes()
    packets = [*parser.parse(raw), *parser.parse(b"")]
    messages = [{"event": "ready"}] + [
        {"event": "video", "codec": "h265", "data": base64.b64encode(bytes(packet)).decode()}
        for packet in packets
    ]
    worker = tmp_path / "worker.mjs"
    worker.write_text(
        'import readline from "node:readline";'
        'const r=readline.createInterface({input:process.stdin});'
        'r.on("line", line => {const m=JSON.parse(line);'
        f'if(m.operation==="initialize") for (const message of {json.dumps(messages)}) console.log(JSON.stringify(message));'
        'if(m.operation==="close") process.exit(0);});'
    )
    spawn = asyncio.create_subprocess_exec

    async def spawn_fixture(*args, **kwargs):
        return await spawn(args[0], str(worker), **kwargs)

    output = io.BytesIO()
    monkeypatch.setattr(adapter.asyncio, "create_subprocess_exec", spawn_fixture)
    monkeypatch.setattr(adapter, "sys", SimpleNamespace(stdout=SimpleNamespace(buffer=output)))

    async def exercise():
        oracle = adapter.NativeOracle({"mode": "live"})
        publisher = adapter.NativeVideoOutput()
        try:
            await oracle.start()
            for _ in packets:
                codec, data = await asyncio.wait_for(oracle.frames.get(), 1)
                publisher.write(codec, data)
            assert publisher.started and output.getvalue().startswith(b"PRLV")
        finally:
            await oracle.close()

    asyncio.run(exercise())


def test_opt_in_native_recording_does_not_fall_back_to_web_or_live():
    import ast
    import os

    helper_path = PATH.with_name("pro_event_helper.py")
    entry = next(n for n in ast.parse(helper_path.read_text()).body
                 if isinstance(n, ast.AsyncFunctionDef) and n.name == "run_with_native")
    calls = []

    async def native(config, helper):
        calls.append(config["recordId"])
        raise RuntimeError("native link closed")

    async def forbidden(*args, **kwargs):
        raise AssertionError("An explicit native saved playback must stay on its own route")

    def load(*, recording=False):
        assert recording
        return native

    namespace = dict(Any=object, os=os, load_native_runner=load, run_recording_with_recovery=forbidden,
                     run=forbidden, run_c31_snapshot=forbidden, __name__=__name__)
    exec(compile(ast.Module(body=[entry], type_ignores=[]), str(helper_path), "exec"), namespace)
    config = {"mode": "recording", "nativeRecording": True, "nativeRtc": {"synthetic": True}, "recordId": 42}
    with pytest.raises(RuntimeError, match="native link closed"):
        asyncio.run(namespace["run_with_native"](config))
    assert calls == [42]
    with pytest.raises(RuntimeError, match="saved-recording route unavailable"):
        asyncio.run(namespace["run_with_native"]({**config, "nativeRtc": None}))
    assert calls == [42]


def test_native_still_uses_decoded_dimensions_and_closes_its_worker(monkeypatch):
    import base64
    from types import SimpleNamespace
    import av

    def coded_frame(width, height):
        encoder = av.CodecContext.create("libx264", "w")
        encoder.width, encoder.height, encoder.pix_fmt = width, height, "yuv420p"
        from fractions import Fraction
        encoder.time_base = Fraction(1, 25)
        encoder.options = {"tune": "zerolatency", "preset": "ultrafast"}
        frame = av.VideoFrame(width, height, "yuv420p")
        frame.pts = 0
        return b"".join(bytes(packet) for packet in [*encoder.encode(frame), *encoder.encode(None)])

    async def exercise():
        configs = []
        close_calls = []
        class Oracle:
            def __init__(self, config):
                configs.append(config)
                self.frames = asyncio.Queue()
                self.failure = asyncio.Event()
                self.diagnostics = {"phase": "connected", "counts": {}}
            async def start(self):
                self.frames.put_nowait(("h264", coded_frame(640, 360)))
                self.frames.put_nowait(("h264", coded_frame(1280, 720)))
            async def close(self):
                close_calls.append(True)
        monkeypatch.setattr(adapter, "NativeOracle", Oracle)
        def encode(frame):
            assert (frame.width, frame.height) == (1280, 720)
            return b"verified-frame"
        helper = SimpleNamespace(encode_live_still=encode, log=lambda _: None)
        result = await adapter.run_native_still({"mode": "snapshot", "nativeStill": True}, helper)
        assert configs[0]["mode"] == "live" and configs[0]["nativePtz"] is False
        assert base64.b64decode(result["data"]["snapshot"]["data"]) == b"verified-frame"
        assert close_calls == [True]
    asyncio.run(exercise())
