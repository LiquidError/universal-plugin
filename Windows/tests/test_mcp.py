"""Unit tests for Windows/mcp/server.py (auth, port validation, URL encoding, error flags)."""

from __future__ import annotations

import http.server
import io
import json
import os
import socket
import sys
import tempfile
import threading
import unittest
from pathlib import Path

MCP_DIR = Path(__file__).resolve().parent.parent / "mcp"
sys.path.insert(0, str(MCP_DIR))

import server as mcp_server  # noqa: E402


class MockControlHandler(http.server.BaseHTTPRequestHandler):
    expected_token = "test-secret-token-0123456789"
    last_request: dict = {}
    health_auths: list = []  # the Authorization of every /health probe

    def log_message(self, format, *args):
        pass

    def _check_auth(self) -> bool:
        auth = self.headers.get("Authorization", "")
        if auth != f"Bearer {self.expected_token}":
            self._send_json(401, {"ok": False, "error": "unauthorized"})
            return False
        return True

    def _send_json(self, code: int, payload: dict):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        MockControlHandler.last_request = {
            "method": "GET",
            "path": self.path,
            "host": self.headers.get("Host", ""),
            "auth": self.headers.get("Authorization", ""),
        }
        if self.path == "/health":
            MockControlHandler.health_auths.append(self.headers.get("Authorization", ""))
        if not self._check_auth():
            return
        if self.path == "/health":
            self._send_json(200, {"ok": True, "pid": os.getpid()})
            return
        if self.path == "/instances":
            self._send_json(
                200,
                {
                    "ok": True,
                    "instances": [
                        {"id": "inst/1", "kind": "Instrument"},
                    ],
                },
            )
            return
        if self.path == "/instance/inst%2F1/state":
            self._send_json(
                200,
                {
                    "id": "inst/1",
                    "isError": True,
                    "status": "compile error: syntax",
                    "code": "broken",
                },
            )
            return
        self._send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
        MockControlHandler.last_request = {
            "method": "POST",
            "path": self.path,
            "host": self.headers.get("Host", ""),
            "auth": self.headers.get("Authorization", ""),
            "content_type": self.headers.get("Content-Type", ""),
            "body": json.loads(body),
        }
        if not self._check_auth():
            return
        if self.path == "/instance/inst%2F1/param":
            data = json.loads(body)
            if data.get("name") == "fail":  # as a native patch write fails: no `error`
                self._send_json(200, {"ok": False, "status": "unknown param"})
            else:
                self._send_json(200, {"ok": True, "name": data.get("name")})
            return
        if self.path == "/instance/inst%2F1/ui_agent":
            data = json.loads(body)
            self._send_json(200, {"ok": True, "op": data.get("op"), "data": {"components": [{"ref": "c1", "component": "slider", "label": "Cutoff"}]}})
            return
        self._send_json(404, {"ok": False, "error": f"bad path: {self.path}"})


class TestMcpServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = None
        cls.port = 0
        for port in range(47309, 47289, -1):
            try:
                cls.httpd = http.server.HTTPServer(("127.0.0.1", port), MockControlHandler)
                cls.port = port
                break
            except OSError:
                continue
        if cls.httpd is None:
            raise RuntimeError("Could not bind any mock control port in 47290..47309")
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

        cls.tmp_dir = tempfile.TemporaryDirectory()
        cls.orig_discovery = mcp_server.local_app_data_dir
        mcp_server.local_app_data_dir = lambda: Path(cls.tmp_dir.name)

        # Write one valid server discovery file and one out-of-range port file
        (Path(cls.tmp_dir.name) / "server-99999.json").write_text(
            json.dumps({"port": cls.port, "token": MockControlHandler.expected_token}),
            encoding="utf-8",
        )
        (Path(cls.tmp_dir.name) / "server-evil.json").write_text(
            json.dumps({"port": 8080, "token": "evil"}),
            encoding="utf-8",
        )

    @classmethod
    def tearDownClass(cls):
        mcp_server.local_app_data_dir = cls.orig_discovery
        if cls.httpd is not None:
            cls.httpd.shutdown()
            cls.httpd.server_close()
        cls.tmp_dir.cleanup()

    def test_discover_servers_filters_out_of_range_ports(self):
        servers = mcp_server.discover_servers()
        self.assertEqual(len(servers), 1)
        self.assertEqual(servers[0]["port"], self.port)

    def test_a_stale_file_for_the_same_port_does_not_hide_the_live_one(self):
        live = Path(self.tmp_dir.name) / "server-99999.json"
        stale = Path(self.tmp_dir.name) / "server-00001.json"
        stale.write_text(json.dumps({"port": self.port, "token": "from-a-crash"}), encoding="utf-8")
        real_glob = Path.glob
        try:
            # The order the files are listed in, and which one is newer, each both ways round
            for stale_first, stale_newer in ((True, True), (True, False), (False, True), (False, False)):
                case = (stale_first, stale_newer)
                order = [stale, live] if stale_first else [live, stale]
                Path.glob = lambda self, pattern, order=order: iter(order)
                now = live.stat().st_mtime
                os.utime(stale, (now + 10, now + 10) if stale_newer else (now - 10, now - 10))
                MockControlHandler.health_auths = []
                servers = mcp_server.discover_servers()
                self.assertEqual([s["token"] for s in servers], [MockControlHandler.expected_token], case)
                live_auth = f"Bearer {MockControlHandler.expected_token}"
                # Newest first, whatever the listing order, and a port whose live server answered isn't probed again
                expected = ["Bearer from-a-crash", live_auth] if stale_newer else [live_auth]
                self.assertEqual(MockControlHandler.health_auths, expected, case)
        finally:
            Path.glob = real_glob
            stale.unlink()

    def test_a_request_that_is_not_an_object_is_refused_and_the_next_is_read(self):
        self.assertEqual(mcp_server.handle_rpc([])["error"]["code"], -32600)
        bad_params = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": []}
        self.assertEqual(mcp_server.handle_rpc({**bad_params, "params": [1]})["error"]["code"], -32602)
        bad_args = {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "get_state", "arguments": [1]}}
        self.assertEqual(mcp_server.handle_rpc(bad_args)["error"]["code"], -32602)
        lines = "[]\n" + json.dumps({"jsonrpc": "2.0", "id": 3, "method": "ping"}) + "\n"
        real_in, real_out = sys.stdin, sys.stdout
        sys.stdin, sys.stdout = io.StringIO(lines), io.StringIO()
        try:
            mcp_server.main()
            answers = [json.loads(l) for l in sys.stdout.getvalue().splitlines()]
        finally:
            sys.stdin, sys.stdout = real_in, real_out
        self.assertEqual([a.get("id") for a in answers], [None, 3])
        self.assertIn("result", answers[1])

    def test_params_and_arguments_that_are_not_objects_are_refused_even_when_empty(self):
        for params in ([], "", 0, False):
            ping = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": params})
            self.assertEqual(ping.get("error", {}).get("code"), -32602, repr(params))
        self.assertIn("result", mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "ping"}))
        MockControlHandler.last_request = {}
        for args in ([], "", 0, False):
            call = {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "set_patch", "arguments": args}}
            self.assertEqual(mcp_server.handle_rpc(call).get("error", {}).get("code"), -32602, repr(args))
        self.assertEqual(MockControlHandler.last_request, {})
        omitted = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "list_instances"}})
        self.assertFalse(omitted["result"]["isError"])

    def _free_port(self) -> int:
        for port in range(mcp_server.PORT_MIN, mcp_server.PORT_MAX + 1):
            if port == self.port:
                continue
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
            finally:
                s.close()
        raise RuntimeError("no free port in the control range")

    def test_a_server_that_does_not_answer_in_time_stops_an_untargeted_call(self):
        # A server busy with another request: it takes the connection and says nothing
        busy = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        busy.bind(("127.0.0.1", self._free_port()))
        busy.listen(4)
        busy_file = Path(self.tmp_dir.name) / "server-busy.json"
        busy_file.write_text(json.dumps({"port": busy.getsockname()[1], "token": "busy-token"}), encoding="utf-8")
        try:
            MockControlHandler.last_request = {}
            res = mcp_server.call_tool("set_patch", {"code": "// new"})
            self.assertFalse(res["ok"])
            self.assertIn("instance_id", res["error"])
            self.assertNotEqual(MockControlHandler.last_request.get("method"), "POST")
            listed = mcp_server.call_tool("list_instances", {})
            self.assertEqual(len(listed["instances"]), 1)
            self.assertIn("didn't answer", listed.get("note", ""))
            # Named, the instance that answered is still reached
            state = mcp_server.call_tool("get_state", {"instance_id": "inst/1"})
            self.assertEqual(state.get("id"), "inst/1")
        finally:
            busy_file.unlink()
            busy.close()

    def test_a_port_where_nothing_listens_is_absent_and_the_one_instance_is_chosen(self):
        gone_file = Path(self.tmp_dir.name) / "server-gone.json"
        gone_file.write_text(json.dumps({"port": self._free_port(), "token": "gone-token"}), encoding="utf-8")
        try:
            state = mcp_server.call_tool("get_state", {})
            self.assertEqual(state.get("id"), "inst/1")
        finally:
            gone_file.unlink()

    def test_missing_arguments_are_refused_and_empty_ones_are_not(self):
        MockControlHandler.last_request = {}
        for name, args in (("edit_patch", {"old_text": "x"}), ("set_patch", {}), ("set_library", {}), ("set_param", {"name": "Cutoff"})):
            res = mcp_server.call_tool(name, {"instance_id": "inst/1", **args})
            self.assertFalse(res["ok"], name)
            self.assertIn("needs", res["error"])
        self.assertEqual(MockControlHandler.last_request, {})
        mcp_server.call_tool("edit_patch", {"instance_id": "inst/1", "old_text": "x", "new_text": ""})
        self.assertEqual(MockControlHandler.last_request["body"]["new_text"], "")
        self.assertTrue(mcp_server.call_tool("set_param", {"instance_id": "inst/1", "name": "Cutoff", "value": 0})["ok"])

    def test_initialize_and_tools_list(self):
        init = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertEqual(init["result"]["serverInfo"]["name"], "universal-plugin")

        tools = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
        names = {t["name"] for t in tools["result"]["tools"]}
        self.assertIn("list_instances", names)
        self.assertIn("set_patch", names)
        self.assertIn("set_param", names)

    def test_list_instances_authenticates_and_strips_token(self):
        resp = mcp_server.handle_rpc(
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_instances", "arguments": {}}}
        )
        self.assertFalse(resp["result"]["isError"])
        payload = json.loads(resp["result"]["content"][0]["text"])
        self.assertEqual(len(payload["instances"]), 1)
        self.assertNotIn("_token", payload["instances"][0])
        self.assertEqual(
            MockControlHandler.last_request["auth"], f"Bearer {MockControlHandler.expected_token}"
        )
        self.assertEqual(MockControlHandler.last_request["host"], f"127.0.0.1:{self.port}")

    def test_set_param_url_encodes_instance_id_and_propagates_ok_false_as_isError(self):
        ok_resp = mcp_server.handle_rpc(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "set_param",
                    "arguments": {"instance_id": "inst/1", "name": "Cutoff", "value": 0.5},
                },
            }
        )
        self.assertFalse(ok_resp["result"]["isError"])
        self.assertEqual(MockControlHandler.last_request["path"], "/instance/inst%2F1/param")
        self.assertEqual(MockControlHandler.last_request["content_type"], "application/json")

        err_resp = mcp_server.handle_rpc(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "set_param",
                    "arguments": {"instance_id": "inst/1", "name": "fail", "value": 0.5},
                },
            }
        )
        self.assertTrue(err_resp["result"]["isError"])

    def test_get_state_with_patch_error_is_not_mcp_tool_error(self):
        resp = mcp_server.handle_rpc(
            {
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {"name": "get_state", "arguments": {"instance_id": "inst/1"}},
            }
        )
        self.assertFalse(resp["result"]["isError"])
        payload = json.loads(resp["result"]["content"][0]["text"])
        self.assertTrue(payload["isError"])

    def test_ui_snapshot_and_act_route_to_ui_agent(self):
        snap = mcp_server.handle_rpc(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {"name": "ui_snapshot", "arguments": {"instance_id": "inst/1"}},
            }
        )
        self.assertFalse(snap["result"]["isError"])
        self.assertEqual(MockControlHandler.last_request["path"], "/instance/inst%2F1/ui_agent")
        self.assertEqual(MockControlHandler.last_request["body"]["op"], "snapshot")

        act = mcp_server.handle_rpc(
            {
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {
                    "name": "ui_act",
                    "arguments": {
                        "instance_id": "inst/1",
                        "steps": [{"ref": "Cutoff", "action": "setValue", "args": [1200]}],
                    },
                },
            }
        )
        self.assertFalse(act["result"]["isError"])
        self.assertEqual(MockControlHandler.last_request["body"]["op"], "act")

        canv = mcp_server.handle_rpc(
            {
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "canvas_act",
                    "arguments": {
                        "instance_id": "inst/1",
                        "action": "addNode",
                        "type": "sample",
                    },
                },
            }
        )
        self.assertFalse(canv["result"]["isError"])
        self.assertEqual(MockControlHandler.last_request["path"], "/instance/inst%2F1/ui_agent")
        self.assertEqual(MockControlHandler.last_request["body"]["op"], "canvas")
        self.assertEqual(MockControlHandler.last_request["body"]["payload"]["action"], "addNode")
        self.assertEqual(MockControlHandler.last_request["body"]["payload"]["type"], "sample")


if __name__ == "__main__":
    unittest.main(verbosity=2)
