import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import {
  ArrowUp,
  Check,
  ChevronDown,
  Settings,
  Square,
  X,
} from "lucide-react";
import {
  clearChat,
  deleteChatKey,
  saveChatKey,
  sendChatPrompt,
  setChatEffort,
  setChatModel,
  stopChat,
  type ChatState,
} from "../bridge";

export interface ModelDef {
  id: string;
  provider: "Gemini" | "Claude";
  label: string;
  note: string;
}

export const LATEST_MODELS: ModelDef[] = [
  { id: "gemini-4-neon", provider: "Gemini", label: "Gemini 4 Neon", note: "Fast frontier coding & DSP" },
  { id: "gemini-4-carbon", provider: "Gemini", label: "Gemini 4 Carbon", note: "Deepest reasoning & synthesis" },
  { id: "gemini-4-argon", provider: "Gemini", label: "Gemini 4 Argon", note: "Efficient frontier reasoning" },
  { id: "gemini-4-hydrogen", provider: "Gemini", label: "Gemini 4 Hydrogen", note: "Instant everyday edits" },
  { id: "claude-sonnet-5-5", provider: "Claude", label: "Claude Sonnet 5.5", note: "Fast agentic sound design" },
  { id: "claude-opus-5-5", provider: "Claude", label: "Claude Opus 5.5", note: "Heavy DSP & multi-voice synths" },
  { id: "claude-fable-5-2", provider: "Claude", label: "Claude Fable 5.2", note: "Maximum long-horizon reasoning" },
  { id: "claude-haiku-5-5", provider: "Claude", label: "Claude Haiku 5.5", note: "Ultra-fast tweaks" },
];

/** A menu opens upward and scrolls when the canvas has too little room above it. */
const fitMenu = (menu: HTMLDivElement | null) => {
  if (!menu) return;
  const top = menu.closest(".canvas-viewport")?.getBoundingClientRect().top ?? 0;
  menu.style.maxHeight = `${Math.max(120, menu.getBoundingClientRect().bottom - top - 8)}px`;
};

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
// The levels native accepts (UPAISession.cpp), as Classic offers them
const EFFORT_CYCLE: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_LABELS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

interface AgentComposerProps {
  chat: ChatState;
  compact?: boolean;
  placeholder?: string;
  value?: string;
  onValueChange?: (v: string) => void;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}

export function AgentComposer({
  chat,
  compact = false,
  placeholder,
  value,
  onValueChange,
  textareaRef: externalRef,
}: AgentComposerProps) {
  const [internalPrompt, setInternalPrompt] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [menuOpen, setMenuOpen] = useState<"none" | "model" | "settings">("none");
  const localRef = useRef<HTMLTextAreaElement | null>(null);
  const taRef = externalRef ?? localRef;

  const prompt = value !== undefined ? value : internalPrompt;
  const setPrompt = (next: string) => {
    if (onValueChange) onValueChange(next);
    else setInternalPrompt(next);
  };

  const activeModel =
    LATEST_MODELS.find((m) => m.id === chat.model) ?? LATEST_MODELS[0];

  useEffect(() => {
    if (menuOpen === "none") return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest(".composer-popover-anchor")) {
        setMenuOpen("none");
      }
    };
    window.addEventListener("mousedown", onDocDown);
    return () => window.removeEventListener("mousedown", onDocDown);
  }, [menuOpen]);

  const baseHeight = compact ? 32 : 46;
  const maxHeight = compact ? 84 : 140;

  const resizeTextarea = () => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(maxHeight, Math.max(baseHeight, ta.scrollHeight))}px`;
  };

  const onSend = () => {
    const trimmed = prompt.trim();
    if (!trimmed || chat.busy) return;
    sendChatPrompt(trimmed);
    setPrompt("");
    if (taRef.current) taRef.current.style.height = `${baseHeight}px`;
  };

  const cycleEffort = () => {
    const idx = EFFORT_CYCLE.indexOf((chat.effort as Effort) || "high");
    const next = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length];
    setChatEffort(next);
  };

  const effortLabel = EFFORT_LABELS[chat.effort as Effort] ?? "High";

  const resolvedPlaceholder =
    placeholder ??
    (chat.hasKey
      ? compact
        ? 'Ask Agent or mutate: "thin for intro", "add filter rise", or describe a sound…'
        : "Describe a synth, filter, modulation, or effect…"
      : "Add a Gemini or Claude API key via the gear icon below, or drive via Antigravity MCP…");

  return (
    <div
      className={`composer-card${compact ? " compact" : ""}`}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <textarea
        ref={taRef}
        className="composer-textarea"
        rows={compact ? 1 : 2}
        placeholder={resolvedPlaceholder}
        value={prompt}
        onChange={(e) => {
          setPrompt(e.target.value);
          resizeTextarea();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onSend();
          }
        }}
      />

      <div className="composer-footer">
        <div className="composer-left">
          {/* Settings Gear / DPAPI API Key & Chat Options Popover */}
          <div className="composer-popover-anchor">
            <Button
              className="composer-icon-btn"
              onClick={() => setMenuOpen(menuOpen === "settings" ? "none" : "settings")}
              aria-label="API Keys and Agent Settings"
              title="API Keys & Agent Settings"
            >
              <Settings size={14} />
            </Button>

            {menuOpen === "settings" && (
              <div ref={fitMenu} className="composer-popover" style={{ width: 324 }}>
                <div className="popover-section-label">API Keys (Windows DPAPI Encrypted)</div>
                <div className="key-status-row">
                  <span className={`key-pill${chat.hasGeminiKey ? " ok" : ""}`}>
                    Gemini {chat.hasGeminiKey ? "Connected" : "Not set"}
                    {chat.hasGeminiKey && (
                      <button
                        type="button"
                        className="key-pill-rm"
                        title="Delete saved Gemini key"
                        aria-label="Delete saved Gemini key"
                        onClick={() => deleteChatKey("gemini")}
                      >
                        <X size={10} />
                      </button>
                    )}
                  </span>
                  <span className={`key-pill${chat.hasAnthropicKey ? " ok" : ""}`}>
                    Claude {chat.hasAnthropicKey ? "Connected" : "Not set"}
                    {chat.hasAnthropicKey && (
                      <button
                        type="button"
                        className="key-pill-rm"
                        title="Delete saved Claude key"
                        aria-label="Delete saved Claude key"
                        onClick={() => deleteChatKey("claude")}
                      >
                        <X size={10} />
                      </button>
                    )}
                  </span>
                </div>
                <div style={{ display: "flex", gap: 6, marginTop: 8 }} data-agent-secret>
                  <input
                    type="password"
                    className="composer-key-input"
                    placeholder="AIza… (Gemini) or sk-ant-… (Claude)"
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && keyInput.trim()) {
                        saveChatKey(keyInput.trim());
                        setKeyInput("");
                        setMenuOpen("none");
                      }
                    }}
                  />
                  <Button
                    className="composer-save-btn"
                    onClick={() => {
                      if (keyInput.trim()) {
                        saveChatKey(keyInput.trim());
                        setKeyInput("");
                        setMenuOpen("none");
                      }
                    }}
                  >
                    Save
                  </Button>
                </div>
                <div className="popover-divider" />
                <button
                  type="button"
                  className="popover-action-row"
                  disabled={chat.busy}
                  onClick={() => {
                    clearChat();
                    setMenuOpen("none");
                  }}
                >
                  Clear conversation
                </button>
              </div>
            )}
          </div>

          {/* Inline Model Picker Pill */}
          <div className="composer-popover-anchor">
            <Button
              className="composer-model-btn"
              onClick={() => setMenuOpen(menuOpen === "model" ? "none" : "model")}
              aria-label="Select Agent Model"
              title="Choose Agent model"
            >
              <span>{activeModel.label}</span>
              <span className="composer-effort-tag">{effortLabel}</span>
              <ChevronDown size={12} style={{ opacity: 0.65 }} />
            </Button>

            {menuOpen === "model" && (
              <div ref={fitMenu} className="composer-popover" style={{ width: 280 }}>
                {(["Gemini", "Claude"] as const).map((prov) => (
                  <div key={prov} className="model-group">
                    <div className="popover-section-label">
                      {prov === "Gemini" ? "Google · Gemini 4" : "Anthropic · Claude 5"}
                    </div>
                    {LATEST_MODELS.filter((m) => m.provider === prov).map((m) => {
                      const selected = m.id === activeModel.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className={`model-row${selected ? " selected" : ""}`}
                          onClick={() => {
                            setChatModel(m.id);
                            setMenuOpen("none");
                          }}
                        >
                          <div className="model-row-text">
                            <span className="model-row-name">{m.label}</span>
                            <span className="model-row-note">{m.note}</span>
                          </div>
                          {selected && <Check size={14} style={{ color: "#60a5fa", flexShrink: 0 }} />}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="composer-right">
          <Button
            className="composer-effort-btn"
            onClick={cycleEffort}
            title="Toggle reasoning effort (Low / Medium / High / Extra high / Max)"
            aria-label="Reasoning Effort"
          >
            Effort: {effortLabel}
          </Button>

          {chat.busy ? (
            <Button
              className="composer-send-circle stop"
              onClick={stopChat}
              title="Stop generation"
              aria-label="Stop Generation"
            >
              <Square size={12} fill="currentColor" />
            </Button>
          ) : (
            <Button
              className="composer-send-circle"
              onClick={onSend}
              disabled={!prompt.trim()}
              title="Send to Agent"
              aria-label="Send Message"
            >
              <ArrowUp size={15} strokeWidth={2.4} />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
