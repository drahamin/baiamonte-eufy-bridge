"""Diagnostic exports accept only settings with known safe types."""

import ast
from pathlib import Path
from typing import Any

path = Path(__file__).parents[1] / "custom_components/eufy_security/diagnostics.py"


def test_unknown_values_and_embedded_identifiers_are_omitted():
    tree = ast.parse(path.read_text())
    namespace = {"Any": Any}
    nodes = [
        node for node in tree.body
        if isinstance(node, ast.Assign)
        or isinstance(node, ast.FunctionDef) and node.name == "_safe_settings"
    ]
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(path), "exec"), namespace)
    assert namespace["_safe_settings"]({
        "port": 3000,
        "sync_interval": True,
        "dashboard_port": "http://host:8000",
        "stream_url": "rtsp://wireless/device-serial",
        "wifi_name": "private",
        "device_name": "private",
        "title": "private",
        "nested": {"serial": "private"},
        "s380_person_from_record": False,
    }) == {"port": 3000, "s380_person_from_record": False}
