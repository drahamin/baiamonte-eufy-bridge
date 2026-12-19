"""Run the real pending-response handler without requiring a Home Assistant installation."""
import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
import pytest

SOURCE=Path(__file__).parents[1]/"custom_components/eufy_security/eufy_security_api/product.py"

def handler():
    tree=ast.parse(SOURCE.read_text())
    node=next(n for n in ast.walk(tree) if isinstance(n,ast.AsyncFunctionDef) and n.name=="_handle_database_query_aic_events")
    errors = ast.parse((SOURCE.parent / "exceptions.py").read_text())
    error = next(n for n in errors.body if isinstance(n, ast.ClassDef) and n.name == "HomeBaseQueryRejected")
    ns = {"Event": object}
    exec(compile(ast.Module(body=[error], type_ignores=[]), str(SOURCE), "exec"), ns)
    exec(compile(ast.Module(body=[node],type_ignores=[]),str(SOURCE),"exec"),ns)
    return ns[node.name]

def test_failed_homebase_read_does_not_become_empty_success():
    async def run():
        pending=asyncio.get_running_loop().create_future()
        owner=SimpleNamespace(_database_query_aic_events_future=pending)
        await handler()(owner,SimpleNamespace(data={"returnCode":-1100,"data":{}}))
        with pytest.raises(RuntimeError, match="evidence unavailable") as failure:
            await pending
        assert failure.value.return_code == -1100
    asyncio.run(run())

@pytest.mark.parametrize("data",[{"returnCode":0,"data":{}},{"data":{"personBasicInfoList":[{"name":"Synthetic"}]}}])
def test_successful_empty_or_legacy_reply_is_preserved(data):
    async def run():
        pending=asyncio.get_running_loop().create_future()
        owner=SimpleNamespace(_database_query_aic_events_future=pending)
        await handler()(owner,SimpleNamespace(data=data))
        assert await pending==data["data"]
    asyncio.run(run())
