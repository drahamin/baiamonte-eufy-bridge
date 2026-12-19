"""Bounded Pro stored image command: no live play, path guard and image validation."""
import ast, asyncio, base64, json, runpy
from pathlib import Path
import pytest
ROOT=Path(__file__).resolve().parents[1]
shared=runpy.run_path(str(ROOT/'tests/test-pro-live-still.py'))
namespace=shared['NAMESPACE']
node=next(n for n in shared['TREE'].body if isinstance(n,ast.ClassDef) and n.name=='ImageCollector')
exec(compile(ast.Module(body=[node],type_ignores=[]),'stored-image','exec'),namespace)

@pytest.mark.parametrize("path", ["/media/Camera00/person.jpg", "/media/Camera00/ai/opaque_crop_ref"])
def test_exact_file_response_and_no_live_play(path):
    async def run():
        oracle=shared['Oracle']()
        collector=namespace['ImageCollector'](dict(file=path,accountId='test',startSeconds=1,endSeconds=2),oracle)
        assert collector.diagnostic_outcome(False) == "before_request"
        collector.send_initial()
        assert collector.diagnostic_outcome(True) == "no_reply"
        assert len(oracle.frames)==1
        # Unmatched replies cannot be attached to this event.
        data=b'\xff\xd8\xff'+b'x'*2000
        collector.add_thumbnail(json.dumps({'file':'other.jpg','content':base64.b64encode(data).decode()}).encode())
        assert not collector.done.is_set()
        assert collector.diagnostic_outcome(True) == "unmatched_reply"
        collector.add_thumbnail(json.dumps({'file':path,'content':base64.b64encode(data).decode()}).encode())
        assert collector.done.is_set() and base64.b64decode(collector.result()['image']['data'])==data
        assert collector.diagnostic_outcome(True) == "image_received"
        assert len(oracle.frames)==1
    asyncio.run(run())

@pytest.mark.parametrize('path',['../private.jpg','https://example.com/x.jpg','x\x00.jpg','x\\y.jpg','x\n.jpg','',None])
def test_refuse_non_image_paths_before_command(path):
    with pytest.raises(ValueError):namespace['ImageCollector'](dict(file=path),shared['Oracle']())

def test_missing_or_invalid_image_is_not_a_success():
    async def run():
        collector=namespace['ImageCollector'](dict(file='frame.jpg',accountId='test',startSeconds=1,endSeconds=2),shared['Oracle']())
        collector.send_initial()
        collector.add_thumbnail(json.dumps({'file':'frame.jpg','content':base64.b64encode(b'not-an-image'*200).decode()}).encode())
        assert collector.done.is_set()
        assert collector.diagnostic_outcome(True) == "invalid_image"
        with pytest.raises(RuntimeError):collector.result()
    asyncio.run(run())
