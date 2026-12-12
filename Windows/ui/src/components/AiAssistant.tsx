import { useEffect, useRef, useState } from "react";
import { clearChat, type ChatState } from "../bridge";
import { LIBRARY_FULL, saveCurrentCanvasPreset } from "../canvas/canvasStore";
import { AgentComposer } from "./AgentComposer";

interface AiAssistantProps {
  chat: ChatState;
  modeLabel?: string;
  paramCount?: number;
  onOpenCanvas?: () => void;
}

const QUICK_PROMPTS = [
  "Build a punchy UK garage groove with sub bass and crisp hats",
  "Add a Kick Lab and Cycle Merger to alternate kicks across Cycles",
  "Add a resonant Filter Sweep rise into the main section",
  "Create a warm ambient intro section with Mood Pad and Echo",
];

export function AiAssistant({
  chat,
  modeLabel = "Sound Canvas",
  paramCount = 0,
  onOpenCanvas,
}: AiAssistantProps) {
  const [prompt, setPrompt] = useState("");
  const [savingOpen, setSavingOpen] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [savedToast, setSavedToast] = useState(false);
  const [saveError, setSaveError] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [chat.messages, chat.phase, chat.busy]);

  const handleNewChat = () => {
    if (chat.busy) return;
    clearChat();
    setPrompt("");
    textareaRef.current?.focus();
  };

  const handleSaveToLibrary = (e: React.FormEvent) => {
    e.preventDefault();
    const saved = saveCurrentCanvasPreset(presetName.trim());
    setSaveError(saved ? "" : LIBRARY_FULL);
    if (!saved) return;
    setPresetName("");
    setSavingOpen(false);
    setSavedToast(true);
    window.setTimeout(() => setSavedToast(false), 1800);
  };

  const isCanvasMode = modeLabel === "Sound Canvas";

  return (
    <div className="ai-stage">
      {/* Minimal Context & Session Header Bar */}
      <div className="ai-topbar">
        <div className="ai-topbar-meta">
          <span className="ai-context-pill">{modeLabel}</span>
          {paramCount > 0 && (
            <span className="ai-topbar-dim">{paramCount} knobs live</span>
          )}
          {chat.messages.length > 0 && (
            <span className="ai-topbar-dim">
              · {chat.messages.length} {chat.messages.length === 1 ? "message" : "messages"}
            </span>
          )}
        </div>

        <div className="ai-topbar-actions">
          {isCanvasMode && (
            savingOpen ? (
              <form className="ai-save-inline" onSubmit={handleSaveToLibrary}>
                <input
                  type="text"
                  value={presetName}
                  autoFocus
                  maxLength={44}
                  placeholder="Preset name…"
                  onChange={(e) => setPresetName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setSavingOpen(false);
                  }}
                />
                <button type="submit" className="ai-clear-btn accent">
                  Save
                </button>
                {saveError && (
                  <div className="csample-status error" role="alert">
                    <span>{saveError}</span>
                  </div>
                )}
                <button
                  type="button"
                  className="ai-clear-btn"
                  onClick={() => setSavingOpen(false)}
                >
                  Cancel
                </button>
              </form>
            ) : (
              <button
                type="button"
                className={`ai-clear-btn${savedToast ? " saved" : ""}`}
                onClick={() => setSavingOpen(true)}
                title="Save the current Sound Canvas into Library -> Canvases for reuse across projects"
              >
                {savedToast ? "Saved to Library" : "Save to Library"}
              </button>
            )
          )}

          {isCanvasMode && onOpenCanvas && (
            <button
              type="button"
              className="ai-clear-btn"
              onClick={onOpenCanvas}
              title="Jump back to Sound Canvas"
            >
              View Canvas
            </button>
          )}

          <button
            type="button"
            className="ai-clear-btn"
            disabled={chat.busy || chat.messages.length === 0}
            onClick={handleNewChat}
            title="Clear conversation and start a fresh context"
          >
            New Chat
          </button>
        </div>
      </div>

      {/* Message Stream */}
      <div className="ai-stream" ref={listRef}>
        {chat.messages.length === 0 ? (
          <div className="ai-empty">
            <div className="ai-empty-title">What should we build?</div>
            <div className="ai-empty-sub">
              Builds directly on your Sound Canvas by default (auto-saved with your Ableton project; click Save to Library to reuse anywhere).
            </div>
            <div className="ai-chips">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  className="ai-chip"
                  onClick={() => {
                    setPrompt(q);
                    textareaRef.current?.focus();
                  }}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {chat.messages.map((m) => (
              <div key={m.id} className={`ai-bubble ${m.role}${m.streaming ? " streaming" : ""}`}>
                {m.role === "assistant" && m.steps && m.steps.length > 0 && (
                  <div className="ai-steps-list">
                    {m.steps.map((st) => (
                      <div key={st.id} className={`ai-step-row ${st.status}`}>
                        <span className="ai-step-dot" aria-hidden="true" />
                        <span className="ai-step-label">{st.label}</span>
                        {st.detail && <span className="ai-step-detail">{st.detail}</span>}
                      </div>
                    ))}
                  </div>
                )}
                {m.text && <div className="ai-bubble-text">{m.text}</div>}
                {m.streaming && chat.busy && (
                  <div className="ai-live-phase">
                    <span className="ai-live-dot" aria-hidden="true" />
                    <span>{chat.phase || "Working…"}</span>
                  </div>
                )}
                {!m.streaming && m.stopped && (
                  <div className="ai-stopped-tag">Stopped</div>
                )}
                {m.role === "system" && m.text.startsWith("Error:") && !chat.busy && (
                  <div className="ai-error-actions">
                    <button
                      type="button"
                      className="ai-error-clear-btn"
                      onClick={handleNewChat}
                    >
                      Clear &amp; Start Fresh
                    </button>
                  </div>
                )}
              </div>
            ))}
            {chat.busy &&
              (chat.messages.length === 0 ||
                chat.messages[chat.messages.length - 1].role !== "assistant" ||
                !chat.messages[chat.messages.length - 1].streaming) && (
                <div className="ai-bubble assistant streaming">
                  <div className="ai-live-phase">
                    <span className="ai-live-dot" aria-hidden="true" />
                    <span>{chat.phase || "Thinking…"}</span>
                  </div>
                </div>
              )}
          </>
        )}
      </div>

      {/* Shared Agent Composer Card */}
      <AgentComposer
        chat={chat}
        value={prompt}
        onValueChange={setPrompt}
        textareaRef={textareaRef}
      />
    </div>
  );
}
