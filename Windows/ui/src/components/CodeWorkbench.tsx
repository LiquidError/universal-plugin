import { useState, type KeyboardEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import {
  saveLibrary,
  savePatch,
  setLocalCode,
  setLocalLibraryCode,
  type StudioState,
} from "../bridge";

interface CodeWorkbenchProps {
  state: StudioState;
}

export function CodeWorkbench({ state }: CodeWorkbenchProps) {
  const [subTab, setSubTab] = useState<string>("patch");

  const effectiveLib = state.libraryEdits ?? state.libraryCode;
  const libEditable = Boolean(state.libraryFiles.current?.editable);

  const handleSave = (reset = false, reload = false) => {
    if (subTab === "library") {
      if (!libEditable) return;
      saveLibrary(effectiveLib, reload);
    } else if (!state.replacePending) {
      savePatch(state.code, { reset, reload });
    }
  };

  const saveOnCtrlS = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      handleSave(e.shiftKey, e.altKey);
    }
  };

  return (
    <div className="subview-pad">
      <Tabs
        value={subTab}
        onValueChange={(v) => v && setSubTab(v)}
        style={{ display: "flex", flexDirection: "column", gap: 10, flex: 1, minHeight: 0 }}
      >
        <div className="bay-head">
          <TabsList className="hw-seg">
            <TabsTab className="hw-seg-item" value="patch">
              Patch JS {state.codeDirty ? "•" : ""}
            </TabsTab>
            <TabsTab className="hw-seg-item" value="library">
              Library ({state.libraryFiles.current?.name || "Default"}) {state.libraryEdits !== null ? "•" : ""}
            </TabsTab>
          </TabsList>

          <div style={{ display: "flex", gap: 7 }}>
            <Button className="hw-key accent" onClick={() => handleSave(false, false)}>
              Compile (Ctrl+S)
            </Button>
            <Button className="hw-key" onClick={() => handleSave(true, false)}>
              Restart
            </Button>
          </div>
        </div>

        <TabsPanel value="patch" style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
          <textarea
            className="code-editor"
            spellCheck={false}
            readOnly={state.replacePending}
            value={state.code}
            onChange={(e) => setLocalCode(e.target.value)}
            onKeyDown={saveOnCtrlS}
          />
        </TabsPanel>

        <TabsPanel value="library" style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
          {!libEditable && (
            <div className="print" style={{ color: "var(--chart-3)", marginBottom: 6 }}>
              Library is frozen (read-only) — copy in Classic UI to edit
            </div>
          )}
          <textarea
            className="code-editor"
            spellCheck={false}
            readOnly={!libEditable}
            value={effectiveLib}
            onChange={(e) => setLocalLibraryCode(e.target.value)}
            onKeyDown={saveOnCtrlS}
          />
        </TabsPanel>
      </Tabs>

      <div className="console-log" aria-label="Engine Logs">
        {state.logs.length === 0 ? (
          <span style={{ color: "var(--label-dim)" }}>
            Engine telemetry &amp; log() output…
          </span>
        ) : (
          state.logs.map((line, i) => <div key={i}>{line}</div>)
        )}
      </div>
    </div>
  );
}
