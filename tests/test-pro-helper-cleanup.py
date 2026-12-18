"""The helper must cancel and unwind before the parent hard-kills its process."""
import ast
import asyncio
import io
import json
import signal
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace

PATH = Path(__file__).parents[1] / "eufy-mega-ws/pro-events/pro_event_helper.py"
TREE = ast.parse(PATH.read_text())


def test_total_budget_cancels_operation_and_removes_signal_handler():
    async def exercise():
        released, signals = [], []
        async def operation(_config):
            try:
                await asyncio.Event().wait()
            finally:
                released.append(True)
        async def bounded(coroutine, timeout):
            assert timeout == 50
            return await asyncio.wait_for(coroutine, timeout=0.001)
        loop = SimpleNamespace(add_signal_handler=lambda *args: signals.append("add"), remove_signal_handler=lambda *args: signals.append("remove"))
        namespace = dict(json=json, signal=signal, sys=SimpleNamespace(stdin=io.StringIO("{}")), run_with_native=operation,
                         asyncio=SimpleNamespace(current_task=asyncio.current_task, get_running_loop=lambda: loop, wait_for=bounded))
        node = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "main")
        exec(compile(ast.Module(body=[node], type_ignores=[]), str(PATH), "exec"), namespace)
        try:
            await namespace["main"]()
            raise AssertionError("expected total timeout")
        except asyncio.TimeoutError:
            pass
        assert released == [True] and signals == ["add", "remove"]
    asyncio.run(exercise())


def test_web_recording_switches_deadlines_only_after_complete_transport():
    async def exercise(complete):
        calls = []
        marker = ContextVar("recording_deadline_fixture", default=None)
        node = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "main")
        web = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "run_web_recording")
        run = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "run")
        validation = next(n for n in run.body if isinstance(n, ast.If)
                          and "Pro recording validation started" in ast.unparse(n))
        fixture = ast.parse("async def finish_recording(collector):\n pass").body[0]
        fixture.body = validation.body
        deadline = SimpleNamespace(when=lambda: 150, reschedule=lambda seconds: calls.append(("deadline", seconds)))

        class Timeout:
            async def __aenter__(self):
                return deadline

            async def __aexit__(self, *args):
                assert marker.get() is None

        def timeout(seconds):
            calls.append(("transport", seconds))
            return Timeout()

        async def operation(_config):
            assert marker.get() is deadline
            return await namespace["finish_recording"](SimpleNamespace(
                buffer=SimpleNamespace(complete=complete),
                validate=lambda: calls.append(("validate", None)),
                result=lambda: {},
            ))

        loop = SimpleNamespace(time=lambda: 140, add_signal_handler=lambda *args: None,
                               remove_signal_handler=lambda *args: None)
        namespace = dict(Any=object, json=json, signal=signal, run_with_native=operation,
                         sys=SimpleNamespace(stdin=io.StringIO('{"mode":"recording"}'), stdout=io.StringIO()),
                         asyncio=SimpleNamespace(current_task=asyncio.current_task, get_running_loop=lambda: loop,
                                                 timeout=timeout, to_thread=asyncio.to_thread),
                         WEB_RECORDING_TRANSPORT_SECONDS=150, WEB_RECORDING_VALIDATION_SECONDS=62,
                         _web_recording_deadline=marker, log=lambda line: calls.append(("log", line)))
        exec(compile(ast.fix_missing_locations(ast.Module(body=[node, web, fixture], type_ignores=[])),
                     str(PATH), "exec"), namespace)
        if complete:
            await namespace["main"]()
            assert calls == [("transport", 150), ("deadline", 202),
                             ("log", "Pro recording validation started"), ("validate", None)]
        else:
            try:
                await namespace["main"]()
            except RuntimeError as error:
                assert str(error) == "Stored recording did not complete"
            else:
                raise AssertionError("expected incomplete recording to fail")
            assert calls == [("transport", 150)]
    asyncio.run(exercise(True))
    asyncio.run(exercise(False))


def test_pro_hangup_before_command_channel_fails_without_waiting_for_deadline():
    async def exercise():
        nodes = [node for node in ast.walk(TREE) if isinstance(node, ast.AsyncFunctionDef) and node.name == "receive_signals"]
        node = nodes[0]
        # The receiver uses enclosing run state in production. Recreate that
        # scope without importing hardware/crypto dependencies into these tests.
        wrapper = ast.parse("async def exercise_receiver():\n answered = remote_hangup = False\n answer_task = None\n remote_inline_candidates=0\n offer_full_sdp=False\n signalling_authorized = relay_granted = offer_received = answer_sent = call_acknowledged = False\n").body[0]
        wrapper.body.extend([node, *ast.parse("await receive_signals()\nreturn remote_hangup").body])
        ast.fix_missing_locations(wrapper)
        class Socket:
            def __aiter__(self): return self
            async def __anext__(self):
                if getattr(self, "sent", False): raise StopAsyncIteration
                self.sent = True
                return "synthetic-hangup"
        collector = SimpleNamespace(error=None, done=asyncio.Event())
        namespace = dict(websocket=Socket(), parse_signal=lambda raw: ({"action": 3, "dataType": "hangup"}, None),
                         command_open=False, signalling_mode="scall", collector=collector, log=lambda text: None,
                         RecordingCollector=type("RecordingCollector", (), {}))
        exec(compile(ast.Module(body=[wrapper], type_ignores=[]), str(PATH), "exec"), namespace)
        assert await namespace["exercise_receiver"]() is True
        assert collector.done.is_set()
        assert str(collector.error) == "HomeBase Pro ended the call before its command channel opened"
    asyncio.run(exercise())


def test_signed_session_hangup_is_bounded_and_preserves_closed_socket_failures():
    async def exercise():
        logs=[]
        node=next(n for n in TREE.body if isinstance(n,ast.AsyncFunctionDef) and n.name=="release_pro_signalling")
        ns={"Signal":object,"asyncio":asyncio,"log":logs.append}
        exec(compile(ast.Module(body=[node],type_ignores=[]),str(PATH),"exec"),ns)
        class Signal:
            def __init__(self,fail=False):self.calls=[];self.fail=fail
            async def action(self,kind,data):
                self.calls.append((kind,data))
                if self.fail:raise ConnectionError("closed")
        for fail in [False,True]:
            signalling=Signal(fail)
            await ns["release_pro_signalling"](signalling)
            assert signalling.calls==[("hangup",{})]
        assert len(logs)==2
    asyncio.run(exercise())


def test_session_release_is_inside_open_signalling_context_and_after_owned_stop():
    run=next(n for n in TREE.body if isinstance(n,ast.AsyncFunctionDef) and n.name=="run")
    context=next(n for n in ast.walk(run) if isinstance(n,ast.AsyncWith) and any(isinstance(c,ast.Call) and isinstance(c.func,ast.Attribute) and c.func.attr=="connect" for c in ast.walk(n.items[0].context_expr)))
    cleanup=next(n for n in ast.walk(context) if isinstance(n,ast.Try) and any(isinstance(c,ast.Call) and isinstance(c.func,ast.Name) and c.func.id=="release_pro_signalling" for f in n.finalbody for c in ast.walk(f)))
    text=ast.unparse(ast.Module(body=cleanup.finalbody,type_ignores=[]))
    assert text.index('collector.stop()')<text.index('release_pro_signalling(signal)')


def test_refused_auth_and_busy_session_finish_without_waiting_for_deadline():
    async def exercise(inner,data):
        node=next(n for n in ast.walk(TREE) if isinstance(n,ast.AsyncFunctionDef) and n.name=="receive_signals")
        wrapper=ast.parse("async def receiver_scope():\n answered=remote_hangup=False\n answer_task=None\n remote_inline_candidates=0\n offer_full_sdp=False\n signalling_authorized=relay_granted=offer_received=answer_sent=call_acknowledged=False\n").body[0]
        wrapper.body.extend([node,ast.parse("await receive_signals()").body[0]]);ast.fix_missing_locations(wrapper)
        class Socket:
            def __aiter__(self):return self
            async def __anext__(self):
                if getattr(self,"sent",False):raise StopAsyncIteration
                self.sent=True;return "fixture"
        collector=SimpleNamespace(error=None,done=asyncio.Event())
        ns={"websocket":Socket(),"parse_signal":lambda _: (inner,data),"command_open":False,"signalling_mode":"scall","collector":collector,"log":lambda _:None}
        exec(compile(ast.Module(body=[wrapper],type_ignores=[]),str(PATH),"exec"),ns)
        await ns["receiver_scope"]()
        assert collector.done.is_set() and isinstance(collector.error,RuntimeError)
    for inner,data in [({"action":1,"code":403},None),({"action":3,"dataType":"scall"},{"status":486}),({"action":3,"dataType":"scall"},{"status":408})]:
        asyncio.run(exercise(inner,data))
