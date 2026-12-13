import { createAgent, type AgentStep } from "@ui-sdk/react/agent";

// Must be imported before React mounts so every @ui-sdk component registers itself.
export const agent = createAgent({
  allow: () => true,
});

interface PendingAgentReq {
  id: string;
  op: "snapshot" | "query" | "act" | "canvas";
  payload?: unknown;
}

declare global {
  interface Window {
    agent?: typeof agent;
    __upAgentDispatch?: (reqJson: string) => void;
    /** Set by native while __upAgentDispatch runs: the request's id. */
    __upAgentRequest?: string;
    __upPostNative?: (msg: Record<string, unknown>) => void;
    __upCanvasDispatch?: (cmd: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
  }
}

Object.assign(window, { agent });

// Called by native C++ UPWebView to run @ui-sdk agent & Canvas commands and post results back over WebMessage.
window.__upAgentDispatch = async (reqJson: string) => {
  let req: PendingAgentReq;
  try {
    req = JSON.parse(reqJson) as PendingAgentReq;
  } catch {
    return;
  }
  const reply = (ok: boolean, data: unknown) => {
    window.__upPostNative?.({
      type: "agentResult",
      id: req.id,
      ok,
      data,
    });
  };

  if (req.op === "canvas") {
    try {
      if (typeof window.__upCanvasDispatch !== "function") {
        reply(false, { error: "Canvas controller is not mounted" });
        return;
      }
      const res = await window.__upCanvasDispatch(
        (req.payload as Record<string, unknown>) ?? { action: "getCanvas" }
      );
      reply(res.ok !== false, res);
    } catch (err) {
      reply(false, { error: String(err) });
    }
    return;
  }

  if (req.op === "snapshot") {
    try {
      const canvasInfo =
        typeof window.__upCanvasDispatch === "function"
          ? await window.__upCanvasDispatch({ action: "getCanvas" })
          : null;
      reply(true, {
        components: agent.snapshot(),
        canvas: canvasInfo && canvasInfo.ok ? canvasInfo.canvas : undefined,
        canvasNote: canvasInfo?.note,
      });
    } catch (err) {
      reply(false, { error: String(err) });
    }
    return;
  }

  if (req.op === "query") {
    Promise.resolve(agent.query((req.payload as Record<string, unknown>) ?? {}))
      // A query it can't run resolves too, with { error } where the list should be
      .then((res) => ("error" in res ? reply(false, res) : reply(true, { result: res })))
      .catch((err) => reply(false, { error: String(err) }));
    return;
  }

  if (req.op === "act") {
    const body = (req.payload as { steps?: AgentStep[] }) ?? {};
    const steps = Array.isArray(body.steps) ? body.steps : [];
    Promise.resolve(agent.act({ steps }))
      .then((res) => reply(res.ok, res))
      .catch((err) => reply(false, { error: String(err) }));
  }
};
