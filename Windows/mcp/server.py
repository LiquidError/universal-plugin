#!/usr/bin/env python3
"""
Universal Plug-In MCP Server (stdio JSON-RPC 2.0, zero external dependencies).

Talks to the authenticated localhost HTTP control server embedded inside
UniversalPlugin.vst3 so Antigravity (or any MCP client) can live-code DSP
patches, read compile errors, tweak parameters, inspect probes, and audition
MIDI inside Ableton Live.
"""

import json
import os
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


SERVER_NAME = "universal-plugin"
SERVER_VERSION = "0.1.0"
PROTOCOL_VERSION = "2024-11-05"
PORT_MIN = 47290
PORT_MAX = 47310


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "Redirects blocked", headers, fp)


# Bypass system HTTP proxies and disable redirects to prevent SSRF on localhost requests
_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    _NoRedirectHandler(),
)


def local_app_data_dir() -> Path:
    la = os.environ.get("LOCALAPPDATA")
    if la:
        return Path(la) / "UniversalPlugin"
    return Path.home() / "AppData" / "Local" / "UniversalPlugin"


def http_json(
    port: int,
    path: str,
    token: str,
    method: str = "GET",
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 5.0,
) -> Tuple[int, Any]:
    if not (PORT_MIN <= port <= PORT_MAX):
        return 0, {"error": f"port {port} outside allowed range {PORT_MIN}..{PORT_MAX}"}
    if not path.startswith("/"):
        return 0, {"error": "invalid request path"}
    url = f"http://127.0.0.1:{port}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "Host": f"127.0.0.1:{port}",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with _OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"error": raw or str(e)}
    except Exception as e:
        # A server that took the connection and didn't answer in time is there (busy with another client),
        # unlike a port where nothing listens. urllib wraps a failed connect in URLError, one that timed out
        # too (seen on Windows: a port of 127.0.0.1 where nothing listens isn't refused within discovery's
        # 0.4 s), and lets a timeout waiting for the answer through as it is.
        return 0, {"error": str(e), "answerTimedOut": isinstance(e, (TimeoutError, socket.timeout))}


# For every ui_* and canvas_act call: the plug-in waits up to 2.5 s for the window, then up to 15 s more for
# a patch replacement the window has begun (UPWebView.cpp, uiAgentChannel), and answers only after that.
UI_AGENT_TIMEOUT = 20.0


def discover_servers(silent: Optional[List[int]] = None) -> List[Dict[str, Any]]:
    """The servers that answer to their token. The ports that took the connection and didn't answer in
    time go in `silent`: their instances are unknown, not absent."""
    candidates: List[Tuple[float, int, str]] = []
    d = local_app_data_dir()
    if d.exists():
        for f in d.glob("server-*.json"):
            try:
                info = json.loads(f.read_text(encoding="utf-8"))
                p = int(info.get("port", 0))
                tok = str(info.get("token", ""))
                if PORT_MIN <= p <= PORT_MAX and tok:
                    candidates.append((f.stat().st_mtime, p, tok))
            except Exception:
                pass

    # A DAW that crashed leaves its file behind, and another can have the port by now. Only the one that
    # answers to its token is live. The newest file of a port is tried first: a server writes its file when
    # it takes the port, so a live one's file is newer than any left by a server before it. A port where the
    # newest one gets no answer isn't tried again, so a pile of old files costs one short wait.
    candidates.sort(key=lambda c: -c[0])
    live = []
    seen_ports = set()
    for _, p, tok in candidates:
        if p in seen_ports:
            continue
        status, body = http_json(p, "/health", tok, timeout=0.4)
        if status == 0:  # no answer there, whatever the token
            seen_ports.add(p)
            if silent is not None and isinstance(body, dict) and body.get("answerTimedOut"):
                silent.append(p)
            continue
        if status == 200 and isinstance(body, dict) and body.get("ok"):
            seen_ports.add(p)
            live.append({"port": p, "token": tok, "pid": body.get("pid")})
    return live


def all_instances(silent: Optional[List[int]] = None) -> List[Dict[str, Any]]:
    """Every instance of the servers that answered. A server that didn't answer in time goes in `silent`."""
    out = []
    for srv in discover_servers(silent):
        port = srv["port"]
        tok = srv["token"]
        status, body = http_json(port, "/instances", tok, timeout=1.5)
        if status == 200 and isinstance(body, dict):
            for inst in body.get("instances", []):
                inst["serverPort"] = port
                inst["pid"] = srv.get("pid")
                inst["_token"] = tok
                out.append(inst)
        elif silent is not None and status == 0 and isinstance(body, dict) and body.get("answerTimedOut"):
            silent.append(port)
    return out


def silent_note(silent: List[int]) -> str:
    return (
        f"{len(silent)} Universal Plug-In server(s) didn't answer in time (busy with another request?): "
        "their instances aren't listed"
    )


def resolve_instance(instance_id: Optional[str]) -> Tuple[Optional[int], Optional[str], Optional[str], Optional[str]]:
    silent: List[int] = []
    insts = all_instances(silent)
    if instance_id:
        for inst in insts:
            if inst.get("id") == instance_id:
                return inst["serverPort"], inst["_token"], inst["id"], None
        ids = [i.get("id") for i in insts]
        if silent:
            return None, None, None, f"Instance '{instance_id}' not found; {silent_note(silent)}. Try again. Active instances: {ids}"
        if not insts:
            return None, None, None, (
                "No running Universal Plug-In VST3 instances found. "
                "Drop Universal Plug-In onto a track in Ableton Live first."
            )
        return None, None, None, f"Instance '{instance_id}' not found. Active instances: {ids}"
    # The one instance that answered isn't the only one when a server said nothing: it would be a guess.
    if silent:
        ids = [i.get("id") for i in insts]
        return None, None, None, f"{silent_note(silent)}, so none is chosen for you; pass instance_id. Active: {ids}"
    if not insts:
        return None, None, None, (
            "No running Universal Plug-In VST3 instances found. "
            "Drop Universal Plug-In onto a track in Ableton Live first."
        )
    if len(insts) == 1:
        return insts[0]["serverPort"], insts[0]["_token"], insts[0]["id"], None
    ids = [{"id": i.get("id"), "component": i.get("component"), "linkedPatch": i.get("linkedPatch")} for i in insts]
    return None, None, None, f"Multiple instances are running; pass instance_id. Active: {json.dumps(ids)}"


TOOLS = [
    {
        "name": "list_instances",
        "description": "List all running Universal Plug-In VST3 instances inside Ableton Live (or any DAW host), with component type (aumu=instrument, aumf=MIDI+audio, aufx=audio effect), sample rate, CPU load, status, and linked patch.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "get_state",
        "description": "Get the full live state of a Universal Plug-In instance: current JS patch code and library code as the editor shows them (`unsavedEdits` / `libraryUnsavedEdits` say whether that includes edits the user hasn't saved, and the status is then for the last saved version), compile status/errors, declared parameters & values, recent log() output, saved patches, and bundled examples.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "string", "description": "Optional instance ID from list_instances (auto-selected if only one instance is open and every running DAW answered; otherwise required)."}
            },
        },
    },
    {
        "name": "set_patch",
        "description": "Replace the entire JavaScript patch code in a running Universal Plug-In instance, update the editor, compile in the V8 audio engine, and return the compile result (including any syntax/runtime error, declared params, and logs). `pending: true` means it is saved but not compiled yet (`engineAlive` says whether audio runs): the compile result is unknown until the engine has compiled it, and get_state shows the previous version's status until then. `superseded: true` (with `ok: true`): a newer save replaced it before it compiled, so it never ran; `replacementStatus`, `replacementIsError` and `replacementLibraryError` are the newer save's result. `unknown: true`: its outcome is no longer available (it may have compiled, or been replaced before it ran); `currentStatus` is the newest compile's. Refused while the user has unsaved edits you haven't read with get_state.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "code": {"type": "string", "description": "Complete JavaScript source code for the patch."},
                "instance_id": {"type": "string", "description": "Optional instance ID."},
                "reset": {"type": "boolean", "description": "If true, reset JS state (like Ctrl+Shift+S). Default false."},
                "reload": {"type": "boolean", "description": "If true, also reset all knob values to defaults. Default false."},
            },
            "required": ["code"],
        },
    },
    {
        "name": "edit_patch",
        "description": "Make a targeted search-and-replace edit in the current patch JS code, compile immediately, and return the compile status and any errors. `pending: true` means it is saved but not compiled yet (`engineAlive` says whether audio runs): the compile result is unknown until the engine has compiled it, and get_state shows the previous version's status until then. `superseded: true` (with `ok: true`): a newer save replaced it before it compiled, so it never ran; `replacementStatus`, `replacementIsError` and `replacementLibraryError` are the newer save's result. `unknown: true`: its outcome is no longer available (it may have compiled, or been replaced before it ran); `currentStatus` is the newest compile's.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "old_text": {"type": "string", "description": "Exact existing snippet to replace."},
                "new_text": {"type": "string", "description": "Replacement snippet."},
                "instance_id": {"type": "string", "description": "Optional instance ID."},
            },
            "required": ["old_text", "new_text"],
        },
    },
    {
        "name": "set_library",
        "description": "Replace library.js of the instance's current editable library and restart the audio context. `pending: true` means it is saved but not compiled yet (`engineAlive` says whether audio runs): the compile result is unknown until the engine has compiled it, and get_state shows the previous version's status until then. `superseded: true` (with `ok: true`): a newer save replaced it before it compiled, so it never ran; `replacementStatus`, `replacementIsError` and `replacementLibraryError` are the newer save's result. `unknown: true`: its outcome is no longer available (it may have compiled, or been replaced before it ran); `currentStatus` is the newest compile's. Refused while the user has unsaved edits you haven't read with get_state.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "code": {"type": "string", "description": "Complete JavaScript source for library.js."},
                "instance_id": {"type": "string", "description": "Optional instance ID."},
            },
            "required": ["code"],
        },
    },
    {
        "name": "set_param",
        "description": "Set a patch parameter knob by name or index (in real patch units, e.g. Hz or dB) and sync it to Ableton Live and the plugin UI.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "value": {"type": "number", "description": "Parameter value in patch units (e.g., 1200 for a Cutoff in Hz)."},
                "name": {"type": "string", "description": "Parameter name as declared in param(name, ...)."},
                "index": {"type": "integer", "description": "0-based parameter slot index (alternative to name)."},
                "instance_id": {"type": "string", "description": "Optional instance ID."},
            },
            "required": ["value"],
        },
    },
    {
        "name": "send_midi",
        "description": "Inject MIDI message(s) directly into the running Universal Plug-In audio engine (e.g., noteOn 0x90/144, noteOff 0x80/128, CC 0xB0/176).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "status": {"type": "integer", "description": "MIDI status byte (e.g. 144 for noteOn ch1, 128 for noteOff ch1)."},
                "d1": {"type": "integer", "description": "MIDI data byte 1 (e.g. note number 60 = C4)."},
                "d2": {"type": "integer", "description": "MIDI data byte 2 (e.g. velocity 100)."},
                "events": {
                    "type": "array",
                    "description": "Optional list of {status, d1, d2} objects to send together.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "status": {"type": "integer"},
                            "d1": {"type": "integer"},
                            "d2": {"type": "integer"},
                        },
                        "required": ["status", "d1", "d2"],
                    },
                },
                "instance_id": {"type": "string", "description": "Optional instance ID."},
            },
        },
    },
    {
        "name": "load_example",
        "description": "Load a bundled or library example patch into the instance (e.g., '08-polysynth-v1.js', '05-delay.js').",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Example filename (see get_state -> examples)."},
                "library": {"type": "string", "description": "Optional library ID if loading from another library."},
                "instance_id": {"type": "string", "description": "Optional instance ID."},
            },
            "required": ["name"],
        },
    },
    {
        "name": "link_patch",
        "description": "Link the running instance to a saved patch file in ~/Music/Universal Plug-In/patches/.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Patch filename, e.g. 'acid-bass.js'."},
                "instance_id": {"type": "string", "description": "Optional instance ID."},
            },
            "required": ["name"],
        },
    },
    {
        "name": "get_probes",
        "description": "Read non-zero probe() slots from the running audio engine (meters, envelopes, scopes, custom diagnostics).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "string", "description": "Optional instance ID."}
            },
        },
    },
    {
        "name": "ui_snapshot",
        "description": "Inspect the live Universal Studio UI via Vercel @ui-sdk/react/agent: returns every active visual control (knobs/sliders, tabs, buttons, switches, meters) with ref, label, value, and available actions.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "instance_id": {"type": "string", "description": "Optional instance ID."}
            },
        },
    },
    {
        "name": "ui_query",
        "description": "Search live Studio UI components via @ui-sdk agent query (by label text, component kind, or container).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Optional text filter matching component label."},
                "kind": {"type": "string", "description": "Optional component kind (e.g. 'slider', 'button', 'switch', 'segmented-control')."},
                "within": {"type": "string", "description": "Optional container ref/label."},
                "instance_id": {"type": "string", "description": "Optional instance ID."}
            },
        },
    },
    {
        "name": "ui_act",
        "description": "Drive live Studio UI controls via @ui-sdk agent steps (e.g. [{ref:'Cutoff', action:'setValue', args:[1200]}, {ref:'Inspire', action:'press'}]).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "description": "Ordered @ui-sdk agent steps: each has {ref, action, args?}.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "ref": {"type": "string"},
                            "action": {"type": "string"},
                            "args": {"type": "array"},
                        },
                        "required": ["ref", "action"],
                    },
                },
                "instance_id": {"type": "string", "description": "Optional instance ID."}
            },
            "required": ["steps"],
        },
    },
    {
        "name": "canvas_act",
        "description": "Inspect or mutate the live Universal Studio Sound Canvas directly: getCanvas, addSection, addTemplate (empty/intro/groove/drop/kick-lab), removeSection, clearSection, selectTab, addNode (beat/kick/snare/cycle-merge/splice/bass/lead/pad/sample/morph/drive/filter/echo), removeNode, setNodeParam, connect, disconnectWire, tidy, setPlay, setBpm, setFollowHost (tempo, position, play and stop from the DAW), spark (intro/rise/morph/extend/sample), or savePreset (saves current Canvas to Library -> Canvases). Audio cables decide what an effect changes; a pulse cable from a beat makes kick/snare/bass/lead/sample play its steps.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "description": "Canvas action: getCanvas, addSection, addTemplate, removeSection, clearSection, selectTab, addNode, removeNode, setNodeParam, connect, disconnectWire, tidy, setPlay, setBpm, setFollowHost, spark, savePreset."},
                "sectionId": {"type": "string", "description": "Optional section ID (defaults to active section)."},
                "type": {"type": "string", "description": "Node type for addNode: beat, kick, snare, cycle-merge, splice, bass, lead, pad, sample, morph, drive, filter, echo."},
                "title": {"type": "string", "description": "Optional node title."},
                "params": {"type": "object", "description": "Optional node parameters object."},
                "autoWire": {"type": "boolean", "description": "Auto-wire newly added node (default true)."},
                "nodeId": {"type": "string", "description": "Node ID for setNodeParam, removeNode, or disconnectWire."},
                "wireId": {"type": "string", "description": "Wire ID for disconnectWire."},
                "param": {"type": "string", "description": "Parameter key for setNodeParam."},
                "value": {"description": "Parameter value for setNodeParam."},
                "fromNode": {"type": "string"},
                "fromPort": {"type": "string"},
                "toNode": {"type": "string"},
                "toPort": {"type": "string"},
                "kind": {"type": "string", "description": "Wire kind (audio/pulse), template kind (empty/intro/groove/drop/kick-lab), or spark kind."},
                "tabId": {"type": "string"},
                "name": {"type": "string"},
                "cloneFromId": {"type": "string"},
                "playing": {"type": "boolean"},
                "playMode": {"type": "string", "enum": ["section", "song"]},
                "bpm": {"type": "number"},
                "followHost": {"type": "boolean", "description": "For setFollowHost."},
                "replacePatch": {"type": "boolean", "description": "Let the canvas take the place of a patch that isn't a canvas. A copy of that patch is kept. Only after the user agreed."},
                "full": {"type": "boolean", "description": "For getCanvas: include layout pixel coordinates (default false for compact summary)."},
                "instance_id": {"type": "string", "description": "Optional instance ID."}
            },
            "required": ["action"],
        },
    },
]


def missing_args(name: str, args: Dict[str, Any]) -> List[str]:
    """Required arguments that weren't given. An empty string or a zero counts as given."""
    for tool in TOOLS:
        if tool["name"] == name:
            return [k for k in tool["inputSchema"].get("required", []) if args.get(k) is None]
    return []


def call_tool(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    missing = missing_args(name, args)
    if missing:
        return {"ok": False, "error": f"{name} needs {', '.join(missing)}"}
    if name == "list_instances":
        silent: List[int] = []
        cleaned = [{k: v for k, v in i.items() if k != "_token"} for i in all_instances(silent)]
        listed: Dict[str, Any] = {"instances": cleaned}
        if silent:
            listed["note"] = silent_note(silent)
        return listed

    port, tok, iid, err = resolve_instance(args.get("instance_id"))
    if err or port is None or tok is None or iid is None:
        return {"ok": False, "error": err or "instance resolution failed"}

    safe_id = urllib.parse.quote(iid, safe="")
    base = f"/instance/{safe_id}"
    if name == "get_state":
        _, body = http_json(port, f"{base}/state", tok)
        return body
    if name == "get_probes":
        _, body = http_json(port, f"{base}/probes", tok)
        return body
    if name == "set_patch":
        payload = {
            "code": args.get("code", ""),
            "reset": bool(args.get("reset", False)),
            "reload": bool(args.get("reload", False)),
            "waitMs": 1000,
        }
        _, body = http_json(port, f"{base}/patch", tok, method="POST", payload=payload)
        return body
    if name == "edit_patch":
        payload = {
            "old_text": args.get("old_text", ""),
            "new_text": args.get("new_text", ""),
            "waitMs": 1000,
        }
        _, body = http_json(port, f"{base}/edit_patch", tok, method="POST", payload=payload)
        return body
    if name == "set_library":
        payload = {"code": args.get("code", ""), "waitMs": 1000}
        _, body = http_json(port, f"{base}/library", tok, method="POST", payload=payload)
        return body
    if name == "set_param":
        payload: Dict[str, Any] = {"value": args.get("value", 0.0)}
        if "name" in args:
            payload["name"] = args["name"]
        if "index" in args:
            payload["index"] = args["index"]
        _, body = http_json(port, f"{base}/param", tok, method="POST", payload=payload)
        return body
    if name == "send_midi":
        payload = {}
        if "events" in args:
            payload["events"] = args["events"]
        else:
            payload["status"] = args.get("status", 144)
            payload["d1"] = args.get("d1", 60)
            payload["d2"] = args.get("d2", 100)
        _, body = http_json(port, f"{base}/midi", tok, method="POST", payload=payload)
        return body
    if name == "load_example":
        payload = {"name": args.get("name", ""), "library": args.get("library", "")}
        _, body = http_json(port, f"{base}/load_example", tok, method="POST", payload=payload)
        return body
    if name == "link_patch":
        payload = {"name": args.get("name", "")}
        _, body = http_json(port, f"{base}/link_patch", tok, method="POST", payload=payload)
        return body
    if name == "ui_snapshot":
        payload = {"op": "snapshot", "payload": {}}
        _, body = http_json(port, f"{base}/ui_agent", tok, method="POST", payload=payload, timeout=UI_AGENT_TIMEOUT)
        return body
    if name == "ui_query":
        q: Dict[str, Any] = {}
        for k in ("text", "kind", "within"):
            if k in args and args[k]:
                q[k] = args[k]
        payload = {"op": "query", "payload": q}
        _, body = http_json(port, f"{base}/ui_agent", tok, method="POST", payload=payload, timeout=UI_AGENT_TIMEOUT)
        return body
    if name == "ui_act":
        payload = {"op": "act", "payload": {"steps": args.get("steps", [])}}
        _, body = http_json(port, f"{base}/ui_agent", tok, method="POST", payload=payload, timeout=UI_AGENT_TIMEOUT)
        return body
    if name == "canvas_act":
        cmd = {k: v for k, v in args.items() if k != "instance_id"}
        payload = {"op": "canvas", "payload": cmd}
        _, body = http_json(port, f"{base}/ui_agent", tok, method="POST", payload=payload, timeout=UI_AGENT_TIMEOUT)
        return body
    return {"ok": False, "error": f"Unknown tool: {name}"}


def send_msg(msg: Dict[str, Any]) -> None:
    line = json.dumps(msg, separators=(",", ":"))
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def rpc_error(req_id: Any, code: int, message: str) -> Dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def handle_rpc(req: Any) -> Optional[Dict[str, Any]]:
    # Anything but an object gets an error, and the next line is read as usual.
    if not isinstance(req, dict):
        return rpc_error(None, -32600, "Invalid request: expected a JSON object")
    req_id = req.get("id")
    method = req.get("method", "")
    params = req.get("params")
    if params is None:  # omitted; an empty array or string is not an object
        params = {}
    if not isinstance(params, dict):
        return rpc_error(req_id, -32602, "Invalid params: expected an object") if req_id is not None else None

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        }
    if method == "notifications/initialized":
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        tname = params.get("name", "")
        targs = params.get("arguments")
        if targs is None:
            targs = {}
        if not isinstance(tname, str) or not isinstance(targs, dict):
            return rpc_error(req_id, -32602, "Invalid params: name must be a string and arguments an object")
        res = call_tool(tname, targs)
        is_err = isinstance(res, dict) and (
            bool(res.get("error"))
            or res.get("ok") is False
        )
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{"type": "text", "text": json.dumps(res, indent=2)}],
                "isError": is_err,
            },
        }
    if req_id is not None:
        return rpc_error(req_id, -32601, f"Method not found: {method}")
    return None


def main() -> None:
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
        except Exception:
            continue
        resp = handle_rpc(req)
        if resp is not None:
            send_msg(resp)


if __name__ == "__main__":
    main()
