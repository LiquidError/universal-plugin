import { useSyncExternalStore } from "react";

export interface ParamDecl {
  i: number;
  name: string;
  min: number;
  max: number;
  def: number;
  unit: string;
  curve: "linear" | "log";
  step: number;
  choices?: string[];
}

export interface ExampleInfo {
  name: string;
  title: string;
  needs: string;
  library?: string;
}

export interface PatchFilesInfo {
  files: string[];
  examples: ExampleInfo[];
  otherExamples: ExampleInfo[];
  linked: string | null;
  component: string;
  folder: string | null;
}

export interface LibraryInfo {
  id: string;
  name: string;
  yours?: boolean;
  editable?: boolean;
  fp?: string | null;
}

export interface LibraryFilesInfo {
  libraries: LibraryInfo[];
  current: LibraryInfo | null;
  stamp: string;
  folder: string | null;
}

export interface ChatToolStep {
  id: string;
  name: string;
  label: string;
  status: "running" | "done" | "error";
  detail?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  streaming?: boolean;
  steps?: ChatToolStep[];
  stopped?: boolean;
}

export interface ChatState {
  hasKey: boolean;
  hasGeminiKey: boolean;
  hasAnthropicKey: boolean;
  provider: string;
  model: string;
  effort: string;
  busy: boolean;
  phase: string;
  thinking: string;
  messages: ChatMessage[];
}

export interface SampleRootInfo {
  label: string;
  path: string;
}

export interface SampleLibraryItem {
  name: string;
  fullPath: string;
  relPath: string;
  group: string;
  ext: string;
  sizeBytes: number;
  locked?: boolean;
}

export interface SampleLibraryState {
  folder: string;
  folderName: string;
  files: SampleLibraryItem[];
  truncated: boolean;
}

export interface SampleMetaInfo {
  name: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  peaks: number[];
  error: string;
}

export interface SamplePreviewState extends SampleMetaInfo {
  key: string;
  playing: boolean;
}

export interface StudioState {
  connected: boolean;
  engineAlive: boolean;
  code: string;
  /** The patch a new instrument starts with. While the code still is this, the canvas takes over. */
  starterCode: string;
  /** The last patch native recognised as the plug-in's own: a starter or a library example. */
  shippedCode: string;
  /** The patch as it was last saved or loaded. `code` is that with the edits made in the Code tab. */
  savedCode: string;
  codeDirty: boolean;
  /**
   * The page shows a canvas or a preset that native hasn't taken yet. The Code tab takes no edits
   * until it answers: a refusal goes back to the patch native holds, which they weren't made to.
   */
  replacePending: boolean;
  libraryCode: string;
  /** The library with edits that aren't saved. Null without any. */
  libraryEdits: string | null;
  status: string;
  isError: boolean;
  libraryError: string;
  loadRecentPct: number;
  loadPeakPct: number;
  sampleRate: number;
  numInputs: number;
  numOutputs: number;
  params: ParamDecl[];
  paramValues: number[];
  patchFiles: PatchFilesInfo;
  libraryFiles: LibraryFilesInfo;
  mediaFiles: string[];
  mediaMeta: Record<string, SampleMetaInfo>;
  sampleRoots: SampleRootInfo[];
  sampleLibrary: SampleLibraryState;
  samplePreview: SamplePreviewState | null;
  lastImportedMedia: { name: string; nodeId: string; seq: number; meta?: SampleMetaInfo } | null;
  logs: string[];
  poppedOut: boolean;
  activeNotes: number[];
  chat: ChatState;
}

const DEFAULT_PATCH = `// Warm Analog Polysynth — Move-ready 8-knob starter
const cutoff = param("Cutoff", { min: 120, max: 12000, default: 2200, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 10, default: 1.4 });
const detune = param("Detune", { min: 0, max: 20, default: 6, unit: "ct" });
const attack = param("Attack", { min: 0.003, max: 1.5, default: 0.015, unit: "s", curve: "log" });
const release = param("Release", { min: 0.02, max: 3.5, default: 0.45, unit: "s", curve: "log" });
const level = param("Level", { min: 0, max: 1, default: 0.6 });

class MyVoice extends Voice {
  constructor() {
    super();
    const env = new ADSR(attack, 0.25, 0.72, release);
    this.outL = this.pitch.saw().lpf(cutoff, reso).mul(env).mul(() => 0.2 * level.value);
  }
}
const synth = new Synth({ voice: MyVoice, maxVoices: 8 });
const out = synth.limit();
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = out.value; }
`;

export const liveProbes = new Float32Array(65536);
/** Whether audio is running. When it isn't, liveProbes holds what it last said. */
export const isEngineAlive = () => state.engineAlive;
let probesRevision = 0;
export function getProbesRevision(): number {
  return probesRevision;
}

const initialState: StudioState = {
  connected: false,
  engineAlive: false,
  code: DEFAULT_PATCH,
  starterCode: DEFAULT_PATCH,
  shippedCode: "",
  savedCode: DEFAULT_PATCH,
  codeDirty: false,
  replacePending: false,
  libraryCode: "",
  libraryEdits: null,
  status: "Connecting to audio engine…",
  isError: false,
  libraryError: "",
  loadRecentPct: 0,
  loadPeakPct: 0,
  sampleRate: 48000,
  numInputs: 0,
  numOutputs: 2,
  params: [],
  paramValues: new Array(64).fill(0),
  patchFiles: {
    files: [],
    examples: [],
    otherExamples: [],
    linked: null,
    component: "aumu",
    folder: null,
  },
  libraryFiles: {
    libraries: [],
    current: null,
    stamp: "",
    folder: null,
  },
  mediaFiles: [],
  mediaMeta: {},
  sampleRoots: [],
  sampleLibrary: { folder: "", folderName: "", files: [], truncated: false },
  samplePreview: null,
  lastImportedMedia: null,
  logs: [],
  poppedOut: false,
  activeNotes: [],
  chat: {
    hasKey: false,
    hasGeminiKey: false,
    hasAnthropicKey: false,
    provider: "gemini",
    model: "gemini-4-neon",
    effort: "high",
    busy: false,
    phase: "",
    thinking: "",
    messages: [],
  },
};

let state: StudioState = initialState;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

function setState(patch: Partial<StudioState>) {
  state = { ...state, ...patch };
  emit();
}

export function useStudioState(): StudioState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state
  );
}

export function isNativeWebView(): boolean {
  const w = window as unknown as {
    chrome?: { webview?: { postMessage?: (m: unknown) => void } };
    webkit?: { messageHandlers?: { bridge?: { postMessage?: (m: unknown) => void } } };
  };
  return Boolean(w.chrome?.webview?.postMessage || w.webkit?.messageHandlers?.bridge?.postMessage);
}

export function postNative(msg: Record<string, unknown>): void {
  const w = window as unknown as {
    chrome?: { webview?: { postMessage?: (m: unknown) => void } };
    webkit?: { messageHandlers?: { bridge?: { postMessage?: (m: unknown) => void } } };
  };
  if (w.chrome?.webview?.postMessage) {
    w.chrome.webview.postMessage(msg);
  } else if (w.webkit?.messageHandlers?.bridge?.postMessage) {
    w.webkit.messageHandlers.bridge.postMessage(msg);
  }
}

window.__upPostNative = postNative;

// Local UI actions
/** Edits in the Code tab. Native holds them too, since this page goes away with the window. */
export function setLocalCode(code: string) {
  if (state.replacePending) return;
  setState({ code, codeDirty: code !== state.savedCode });
  postNative({ type: "unsaved", file: "patch", code, base: state.savedCode });
}

export function setLocalLibraryCode(code: string) {
  setState({ libraryEdits: code === state.libraryCode ? null : code });
  postNative({ type: "unsaved", file: "library", code, base: state.libraryCode });
}

export function savePatch(code: string, opts?: { reset?: boolean; reload?: boolean }) {
  setState({ code, savedCode: code, codeDirty: false });
  postNative({
    type: "save",
    code,
    reset: Boolean(opts?.reset),
    reload: Boolean(opts?.reload),
  });
}

/** The card plays another sample now, so why an import failed no longer matters. */
export function forgetImportError(nodeId: string) {
  const last = state.lastImportedMedia;
  if (last?.nodeId === nodeId && last.meta?.error) setState({ lastImportedMedia: { ...last, meta: undefined } });
}

/** The patch the page holds, with what tells whether it is the user's own. */
export const loadedPatch = (): Pick<
  StudioState,
  "code" | "codeDirty" | "starterCode" | "shippedCode" | "patchFiles" | "libraryFiles"
> => state;

/**
 * Who waits to hear whether a replacement was made, in the order they were sent. With the user's patch
 * as the page held it, if the page already shows the other one.
 */
const replaceAnswers: {
  before?: Pick<StudioState, "code" | "savedCode" | "codeDirty">;
  answer?: (replaced: boolean) => void;
}[] = [];

/**
 * Puts a canvas or a preset in the place of the user's own patch. Native keeps that patch in a file
 * first. Resolves to false when it can't, and then the patch stays.
 */
export function replacePatch(code: string): Promise<boolean> {
  const current = state.code;
  const before = { code: current, savedCode: state.savedCode, codeDirty: state.codeDirty };
  // Outside the plug-in (vite in a browser) no answer ever comes.
  setState({ code, savedCode: code, codeDirty: false, replacePending: isNativeWebView() });
  // An agent's, if it asked for this: native refuses it once the agent has stopped waiting.
  postNative({ type: "replacePatch", code, current, agentRequest: window.__upAgentRequest });
  return new Promise((answer) => replaceAnswers.push({ before, answer }));
}

/** The same for an example or a saved patch, which native reads itself. */
export function keepPatchThenLoad(
  load: { type: "loadExample"; name: string; library: string } | { type: "linkPatch"; name: string }
): Promise<boolean> {
  postNative({ type: "replacePatch", load, current: state.code });
  // Without `before`: the page keeps the patch until native sends the other one.
  return new Promise((answer) => replaceAnswers.push({ answer }));
}

export function saveLibrary(code: string, reload = false) {
  setState({ libraryCode: code, libraryEdits: null });
  postNative({ type: "saveLibrary", code, reload });
}

export function setParamValue(index: number, value: number, gesture: "begin" | "move" | "end" | "" = "") {
  const nextVals = state.paramValues.slice();
  nextVals[index] = value;
  setState({ paramValues: nextVals });
  postNative({ type: "setParam", index, value, gesture });
}

export function sendMidi(status: number, d1: number, d2: number) {
  const cmd = status & 0xf0;
  if (cmd === 0x90 && d2 > 0) {
    if (!state.activeNotes.includes(d1)) {
      setState({ activeNotes: [...state.activeNotes, d1] });
    }
  } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
    if (state.activeNotes.includes(d1)) {
      setState({ activeNotes: state.activeNotes.filter((n) => n !== d1) });
    }
  } else if (cmd === 0xb0 && (d1 === 123 || d1 === 120)) {
    setState({ activeNotes: [] });
  }
  postNative({ type: "midi", status, d1, d2 });
}

/** Whether the page has a note-on out for this note that nothing has stopped (a note-off, Panic). */
export const isNoteSounding = (note: number) => state.activeNotes.includes(note);

export function panicAllNotesOff() {
  for (const n of state.activeNotes) {
    postNative({ type: "midi", status: 0x80, d1: n, d2: 0 });
  }
  postNative({ type: "midi", status: 0xb0, d1: 123, d2: 0 });
  setState({ activeNotes: [] });
}

export function loadExample(name: string, library = "") {
  postNative({ type: "loadExample", name, library });
}

export function linkPatch(name: string) {
  postNative({ type: "linkPatch", name });
}

export function createNewPatch(name: string, kind: "synth" | "sound" | "effect" = "synth") {
  postNative({ type: "newPatch", name, kind });
}

export function togglePopOut() {
  postNative({ type: "popOut" });
}

export function switchUiMode(mode: "classic" | "studio") {
  postNative({ type: "switchUi", mode });
}

export function importMediaSample(nodeId = "") {
  postNative({ type: "mediaImport", nodeId });
}

export function importMediaFromPath(path: string, nodeId = "", preview = true) {
  postNative({ type: "mediaImportPath", path, nodeId, preview });
}

export function requestSampleRoots(autoScan = true) {
  postNative({ type: "mediaGetRoots", autoScan });
}

export function browseSampleFolder() {
  postNative({ type: "mediaBrowseFolder" });
}

export function scanSampleFolder(folder: string) {
  postNative({ type: "mediaScanFolder", folder });
}

export function previewSampleFile(opts: { path?: string; mediaName?: string }) {
  postNative({ type: "mediaPreview", path: opts.path ?? "", mediaName: opts.mediaName ?? "" });
}

export function stopSamplePreview() {
  postNative({ type: "mediaStopPreview" });
}

export function revealMediaFolder() {
  postNative({ type: "revealMedia" });
}

// The host opens it in the default browser; it ignores anything but https://.
export function openExternalUrl(url: string) {
  postNative({ type: "openURL", url });
}

export function sendChatPrompt(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  const userMsg: ChatMessage = {
    id: `u-${Date.now()}`,
    role: "user",
    text: trimmed,
  };
  setState({
    chat: {
      ...state.chat,
      busy: true,
      phase: "Connecting…",
      thinking: "",
      messages: [...state.chat.messages, userMsg],
    },
  });
  postNative({
    type: "chat",
    text: trimmed,
    model: state.chat.model,
    effort: state.chat.effort,
    showThinking: false,
  });
}

export function stopChat() {
  if (state.chat.busy) {
    setState({
      chat: {
        ...state.chat,
        phase: "Stopping…",
      },
    });
  }
  postNative({ type: "chatStop" });
}

export function clearChat() {
  setState({ chat: { ...state.chat, messages: [], busy: false, phase: "", thinking: "" } });
  postNative({ type: "chatClear" });
}

export function saveChatKey(key: string) {
  postNative({ type: "chatSetKey", key });
}

export function deleteChatKey(provider: "gemini" | "claude") {
  postNative({ type: "chatDeleteKey", provider });
}

export function setChatModel(model: string) {
  const provider = model.startsWith("gemini-") ? "gemini" : "claude";
  const hasKey = provider === "gemini" ? state.chat.hasGeminiKey : state.chat.hasAnthropicKey;
  setState({ chat: { ...state.chat, model, provider, hasKey } });
  postNative({
    type: "chatSettings",
    model,
    effort: state.chat.effort,
    showThinking: false,
  });
}

export function setChatEffort(effort: "low" | "medium" | "high" | "xhigh" | "max") {
  setState({ chat: { ...state.chat, effort } });
  postNative({
    type: "chatSettings",
    model: state.chat.model,
    effort,
    showThinking: false,
  });
}

// Format a parameter value in real units cleanly
export function formatParamValue(p: ParamDecl, v: number): string {
  if (!Number.isFinite(v)) return "0";
  if (p.choices && p.choices.length > 0) {
    const idx = Math.max(0, Math.min(p.choices.length - 1, Math.round(v)));
    return p.choices[idx];
  }
  const u = (p.unit || "").trim();
  if (u === "Hz" && Math.abs(v) >= 1000) {
    return `${(v / 1000).toFixed(2)} kHz`;
  }
  const span = Math.abs(p.max - p.min);
  const decimals = p.step >= 1 ? 0 : span >= 100 ? 0 : span >= 10 ? 1 : span >= 1 ? 2 : 3;
  const num = v.toFixed(decimals);
  return u ? `${num} ${u}` : num;
}

// Convert between real parameter value and normalized 0..1 slider/dial position
export function valueToNorm(p: ParamDecl, v: number): number {
  const clamped = Math.max(p.min, Math.min(p.max, v));
  if (p.max <= p.min) return 0;
  if (p.curve === "log" && p.min > 0 && p.max > p.min) {
    return Math.log(clamped / p.min) / Math.log(p.max / p.min);
  }
  return (clamped - p.min) / (p.max - p.min);
}

export function normToValue(p: ParamDecl, n: number): number {
  const t = Math.max(0, Math.min(1, n));
  let v: number;
  if (p.curve === "log" && p.min > 0 && p.max > p.min) {
    v = p.min * Math.pow(p.max / p.min, t);
  } else {
    v = p.min + t * (p.max - p.min);
  }
  if (p.step > 0) {
    v = Math.round(v / p.step) * p.step;
  }
  return Math.max(p.min, Math.min(p.max, v));
}

// Install all native -> page callbacks expected by UPWebView.cpp
let initialized = false;
export function initNativeBridge(): void {
  if (initialized) return;
  initialized = true;

  const w = window as unknown as Record<string, unknown>;

  w.__setStarterCode = (code: string) => {
    setState({ starterCode: String(code || "") });
  };
  // With the edits native held while no page was open, if there are any.
  const setCode = (saved: string, edits?: string | null) => {
    const savedCode = String(saved || "");
    setState({ savedCode, code: edits ?? savedCode, codeDirty: typeof edits === "string", connected: true });
  };
  w.__setCode = (code: string, _fromFile?: boolean, edits?: string | null) => setCode(code, edits);
  w.__setShippedCode = (code: string) => setState({ shippedCode: String(code || "") });
  const stillPending = () => replaceAnswers.some((r) => r.before);
  w.__replaceRefused = () => {
    const refused = replaceAnswers.shift();
    if (refused?.before) {
      // A replacement sent since shows now. If it is refused too, the patch to go back to is this one.
      const later = replaceAnswers.find((r) => r.before);
      if (later) later.before = refused.before;
      else setState({ ...refused.before, replacePending: false });
    }
    refused?.answer?.(false);
  };
  w.__replaceAccepted = () => {
    const accepted = replaceAnswers.shift();
    if (state.replacePending && !stillPending()) setState({ replacePending: false });
    accepted?.answer?.(true);
  };
  w.__replaceCode = (code: string) => setCode(code);
  w.__setLibraryCode = (code: string, _fromFile?: boolean, edits?: string | null) => {
    setState({ libraryCode: String(code || ""), libraryEdits: edits ?? null });
  };
  w.__setStatus = (status: string, isError: boolean, libraryError = "") => {
    setState({
      status: String(status || ""),
      isError: Boolean(isError),
      libraryError: String(libraryError || ""),
      connected: true,
    });
  };
  w.__setEngineAlive = (alive: boolean) => {
    setState({ engineAlive: Boolean(alive), connected: true });
  };
  w.__setLoad = (text: string) => {
    const parts = String(text || "").trim().split(/\s+/);
    const r = parseInt(parts[0] || "0", 10) || 0;
    const p = parseInt(parts[1] || "0", 10) || 0;
    setState({ loadRecentPct: r, loadPeakPct: p });
  };
  w.__setParamDecls = (jsonStr: string) => {
    try {
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        const decls: ParamDecl[] = parsed.map((d) => ({
          i: Number(d.i ?? 0),
          name: String(d.name ?? `Knob ${Number(d.i ?? 0) + 1}`),
          min: Number(d.min ?? 0),
          max: Number(d.max ?? 1),
          def: Number(d.def ?? d.default ?? 0),
          unit: String(d.unit ?? ""),
          curve: d.curve === "log" ? "log" : "linear",
          step: Number(d.step ?? 0),
          choices: Array.isArray(d.choices) ? d.choices.map(String) : undefined,
        }));
        setState({ params: decls });
      }
    } catch {
      // ignore malformed decl JSON
    }
  };
  w.__setParamValues = (jsonStr: string) => {
    try {
      const arr = JSON.parse(jsonStr);
      if (Array.isArray(arr)) {
        const next = state.paramValues.slice();
        for (let i = 0; i < Math.min(64, arr.length); i++) {
          const v = Number(arr[i]);
          if (Number.isFinite(v)) next[i] = v;
        }
        setState({ paramValues: next });
      }
    } catch {
      // ignore
    }
  };
  w.__setProbes = (runsJson: string) => {
    try {
      const runs = JSON.parse(runsJson);
      if (Array.isArray(runs)) {
        for (const run of runs) {
          if (Array.isArray(run) && run.length === 2) {
            const start = Number(run[0]) | 0;
            const vals = run[1];
            if (Array.isArray(vals)) {
              for (let j = 0; j < vals.length && start + j < liveProbes.length; j++) {
                const v = Number(vals[j]);
                liveProbes[start + j] = Number.isFinite(v) ? v : 0;
              }
            }
          }
        }
        probesRevision++;
      }
    } catch {
      // ignore
    }
  };
  w.__setPatchFiles = (jsonStr: string) => {
    try {
      const info = JSON.parse(jsonStr);
      if (info && typeof info === "object") {
        setState({
          patchFiles: {
            files: Array.isArray(info.files) ? info.files : [],
            examples: Array.isArray(info.examples) ? info.examples : [],
            otherExamples: Array.isArray(info.otherExamples) ? info.otherExamples : [],
            linked: typeof info.linked === "string" ? info.linked : null,
            component: typeof info.component === "string" ? info.component : "aumu",
            folder: typeof info.folder === "string" ? info.folder : null,
          },
        });
      }
    } catch {
      // ignore
    }
  };
  w.__setLibraryFiles = (jsonStr: string) => {
    try {
      const info = JSON.parse(jsonStr);
      if (info && typeof info === "object") {
        setState({
          libraryFiles: {
            libraries: Array.isArray(info.libraries) ? info.libraries : [],
            current: info.current || null,
            stamp: typeof info.stamp === "string" ? info.stamp : "",
            folder: typeof info.folder === "string" ? info.folder : null,
          },
        });
      }
    } catch {
      // ignore
    }
  };
  w.__setUISources = (jsonStr: string) => {
    try {
      const info = JSON.parse(jsonStr);
      if (info && typeof info === "object") {
        setState({
          sampleRate: Number(info.sampleRate ?? 48000),
          numInputs: Number(info.numInputs ?? 0),
          numOutputs: Number(info.numOutputs ?? 2),
        });
      }
    } catch {
      // ignore
    }
  };
  w.__appendLog = (text: string) => {
    const lines = String(text || "")
      .split(/\r?\n/)
      .filter((l) => l.length > 0);
    if (lines.length === 0) return;
    setState({ logs: [...state.logs, ...lines].slice(-200) });
  };
  w.__setPoppedOut = (popped: boolean) => {
    setState({ poppedOut: Boolean(popped) });
  };
  w.__setMediaFiles = (jsonStr: string) => {
    try {
      const arr = JSON.parse(jsonStr);
      if (Array.isArray(arr)) {
        setState({ mediaFiles: arr.filter((x) => typeof x === "string") });
      }
    } catch {
      // ignore
    }
  };
  w.__mediaImported = (name: string, nodeId?: string, metaJson?: string) => {
    if (!name) return;
    const imported = (meta?: SampleMetaInfo) => ({
      name,
      nodeId: typeof nodeId === "string" ? nodeId : "",
      seq: (state.lastImportedMedia?.seq ?? 0) + 1,
      meta,
    });
    const nextMedia = state.mediaFiles.includes(name)
      ? state.mediaFiles
      : [...state.mediaFiles, name].sort();
    let meta: SampleMetaInfo | undefined;
    if (typeof metaJson === "string" && metaJson.trim()) {
      try {
        const parsed = JSON.parse(metaJson);
        if (parsed && typeof parsed === "object") {
          meta = {
            name: String(parsed.name || name),
            durationSec: Number(parsed.durationSec || 0),
            sampleRate: Number(parsed.sampleRate || 0),
            channels: Number(parsed.channels || 0),
            peaks: Array.isArray(parsed.peaks) ? parsed.peaks.map(Number) : [],
            error: String(parsed.error || ""),
          };
        }
      } catch {
        // ignore
      }
    }
    if (meta?.error) {
      // Not imported, and a file by that name that was there before still is. The card that asked says
      // why, and the sidebar when no card did.
      setState({
        lastImportedMedia: imported(meta),
        ...(nodeId ? {} : { samplePreview: { ...meta, key: name, playing: false } }),
      });
      return;
    }
    const nextMetaMap = meta ? { ...state.mediaMeta, [name]: meta } : state.mediaMeta;
    setState({
      mediaFiles: nextMedia,
      mediaMeta: nextMetaMap,
      lastImportedMedia: imported(meta),
    });
  };
  w.__setSampleRoots = (jsonStr: string) => {
    try {
      const arr = JSON.parse(jsonStr);
      if (Array.isArray(arr)) {
        setState({
          sampleRoots: arr
            .filter((r) => r && typeof r.path === "string")
            .map((r) => ({ label: String(r.label || "Folder"), path: String(r.path) })),
        });
      }
    } catch {
      // ignore
    }
  };
  w.__setSampleLibrary = (jsonStr: string) => {
    try {
      const info = JSON.parse(jsonStr);
      if (info && typeof info === "object") {
        setState({
          sampleLibrary: {
            folder: String(info.folder || ""),
            folderName: String(info.folderName || ""),
            files: Array.isArray(info.files) ? info.files : [],
            truncated: Boolean(info.truncated),
          },
        });
      }
    } catch {
      // ignore
    }
  };
  w.__setSamplePreview = (jsonStr: string) => {
    try {
      const info = JSON.parse(jsonStr);
      if (!info || typeof info !== "object") return;
      if (info.playing === false && !info.key && !info.error) {
        setState({
          samplePreview: state.samplePreview ? { ...state.samplePreview, playing: false } : null,
        });
        return;
      }
      const next: SamplePreviewState = {
        key: String(info.key || ""),
        name: String(info.name || ""),
        playing: Boolean(info.playing),
        durationSec: Number(info.durationSec || 0),
        sampleRate: Number(info.sampleRate || 0),
        channels: Number(info.channels || 0),
        peaks: Array.isArray(info.peaks) ? info.peaks.map(Number) : [],
        error: String(info.error || ""),
      };
      const nextMetaMap =
        next.name && (next.peaks.length > 0 || next.error)
          ? {
              ...state.mediaMeta,
              [next.name]: {
                name: next.name,
                durationSec: next.durationSec,
                sampleRate: next.sampleRate,
                channels: next.channels,
                peaks: next.peaks,
                error: next.error,
              },
            }
          : state.mediaMeta;
      setState({ samplePreview: next, mediaMeta: nextMetaMap });
    } catch {
      // ignore
    }
  };
  w.__setMedia = () => {};
  w.__mediaChanged = () => {};
  w.__setVersion = () => {};
  w.__setThemePref = () => {};
  w.__setListedParameters = () => {};

  // Set when a tool starts; the next streamed text then begins a new paragraph.
  let textAfterTools = false;

  const formatToolLabel = (name: string, input?: Record<string, unknown>): string => {
    if (name === "canvas_act") {
      const act = typeof input?.action === "string" ? input.action : "";
      const title = typeof input?.title === "string" && input.title.trim() ? input.title.trim() : "";
      const type = typeof input?.type === "string" ? input.type : "";
      const secName = typeof input?.name === "string" && input.name.trim() ? input.name.trim() : "";
      switch (act) {
        case "getCanvas": return "Inspecting Sound Canvas";
        case "addNode": return `Add ${title || type || "block"}`;
        case "removeNode": return "Remove block";
        case "setNodeParam": {
          const p = typeof input?.param === "string" ? input.param : "parameter";
          return `Tune ${p}`;
        }
        case "connect": {
          const k = input?.kind === "pulse" ? "pulse" : "audio";
          return `Wire ${k} cable`;
        }
        case "disconnectWire": return "Unplug cable";
        case "addSection":
        case "addTemplate": return secName ? `Create section "${secName}"` : "Create section";
        case "removeSection": return "Remove section";
        case "clearSection": return "Clear section blocks";
        case "selectTab": return "Switch section view";
        case "tidy": return "Tidy Canvas layout";
        case "setPlay": return input?.playing ? "Start playback" : "Stop playback";
        case "setBpm": return typeof input?.bpm === "number" ? `Set tempo to ${Math.round(input.bpm)} BPM` : "Set tempo";
        case "setFollowHost": return input?.followHost === false ? "Stop following the DAW" : "Follow the DAW";
        case "spark": return `Apply ${typeof input?.kind === "string" ? input.kind : "variation"}`;
        case "savePreset": return secName ? `Save preset "${secName}"` : "Save Canvas preset";
        default: return "Update Sound Canvas";
      }
    }
    if (name === "set_param") {
      const n = typeof input?.name === "string" && input.name ? input.name : typeof input?.index === "number" ? `Knob M${input.index + 1}` : "knob";
      return `Adjust ${n}`;
    }
    if (name === "send_midi") return "Audition MIDI notes";
    if (name === "write_patch") return "Compile DSP patch";
    if (name === "write_library") return "Update DSP library";
    if (name === "edit_file") return "Edit DSP code";
    if (name === "read_current_patch") return "Read current patch";
    if (name === "read_library") return "Inspect DSP library";
    if (name === "read_runtime") return "Inspect runtime API";
    if (name === "list_media") return "List imported samples";
    if (name === "get_probes") return "Read live audio probes";
    if (name === "list_patches") return "List saved patches";
    if (name === "read_patch") return "Read saved patch";
    return name || "Working";
  };

  /** Why a tool failed, from the result the history keeps: {"error": …} or "ERROR: …". */
  const failureText = (content: unknown): string | undefined => {
    if (typeof content !== "string") return undefined;
    try {
      const error = (JSON.parse(content) as { error?: unknown } | null)?.error;
      if (typeof error === "string") return error;
    } catch {
      // not JSON
    }
    return content.replace(/^ERROR:\s*/, "") || undefined;
  };

  const ensureStreamingAssistant = (msgs: ChatMessage[]): { list: ChatMessage[]; idx: number } => {
    const list = msgs.slice();
    const lastIdx = list.length - 1;
    if (lastIdx >= 0 && list[lastIdx].role === "assistant" && list[lastIdx].streaming) {
      return { list, idx: lastIdx };
    }
    list.push({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "assistant",
      text: "",
      streaming: true,
      steps: [],
    });
    return { list, idx: list.length - 1 };
  };

  w.__chat = (jsonStr: string) => {
    try {
      const ev = JSON.parse(jsonStr);
      if (!ev || typeof ev !== "object") return;
      const chat: ChatState = { ...state.chat };
      if (ev.ev === "state") {
        chat.hasKey = Boolean(ev.hasKey);
        if (typeof ev.hasGeminiKey === "boolean") chat.hasGeminiKey = ev.hasGeminiKey;
        if (typeof ev.hasAnthropicKey === "boolean") chat.hasAnthropicKey = ev.hasAnthropicKey;
        if (typeof ev.model === "string" && ev.model) {
          chat.model = ev.model;
          chat.provider = ev.model.startsWith("gemini-") ? "gemini" : "claude";
        }
        if (typeof ev.effort === "string") chat.effort = ev.effort;
        const nextBusy = Boolean(ev.busy);
        chat.busy = nextBusy;
        if (!nextBusy) {
          chat.phase = "";
          chat.thinking = "";
          chat.messages = chat.messages.map((m) =>
            m.streaming
              ? {
                  ...m,
                  streaming: false,
                  steps: m.steps?.map((s) => (s.status === "running" ? { ...s, status: "done" } : s)),
                }
              : m
          );
        }
      } else if (ev.ev === "history" && Array.isArray(ev.messages)) {
        const restored: ChatMessage[] = [];
        for (let i = 0; i < ev.messages.length; i++) {
          const m = ev.messages[i];
          if (!m || typeof m !== "object") continue;
          // What became of each tool call is in the user message right after it. Only that one:
          // Gemini's ids (gem_<round>_<n>) come back in every prompt.
          const results = new Map<unknown, Record<string, unknown>>();
          const next = ev.messages[i + 1];
          if (next?.role === "user" && Array.isArray(next.content)) {
            for (const b of next.content) if (b?.type === "tool_result") results.set(b.tool_use_id, b);
          }
          const role = m.role === "user" ? "user" : "assistant";
          let text = "";
          const steps: ChatToolStep[] = [];
          if (typeof m.content === "string") {
            text = m.content;
          } else if (Array.isArray(m.content)) {
            const textParts: string[] = [];
            for (const b of m.content as Record<string, unknown>[]) {
              if (!b || typeof b !== "object") continue;
              if (b.type === "text" && typeof b.text === "string") {
                textParts.push(b.text);
              } else if (b.type === "tool_use" && typeof b.name === "string") {
                const inp = b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : undefined;
                const result = results.get(b.id);
                const ok = result !== undefined && result.is_error !== true;
                // No result yet: native adds them once every tool of the round has run. Running if a
                // turn is (the state comes before the history); the last message decides below.
                const running = result === undefined && chat.busy;
                steps.push({
                  id: typeof b.id === "string" ? b.id : `hstep-${i}-${steps.length}`,
                  name: b.name,
                  label: formatToolLabel(b.name, inp),
                  status: ok ? "done" : running ? "running" : "error",
                  detail: ok || running ? undefined : failureText(result?.content),
                });
              }
            }
            text = textParts.join("\n");
          }
          if (role === "assistant" && (text.trim() || steps.length > 0)) {
            const prev = restored[restored.length - 1];
            if (prev && prev.role === "assistant") {
              prev.text = [prev.text, text].filter((t) => t.trim()).join("\n\n");
              prev.steps = [...(prev.steps ?? []), ...steps];
            } else {
              restored.push({
                id: `h-${i}`,
                role,
                text,
                steps: steps.length > 0 ? steps : undefined,
              });
            }
          } else if (role === "user" && text.trim()) {
            restored.push({ id: `h-${i}`, role, text });
          }
        }
        // Only the turn in progress is still running: its answer is the last message, and what
        // follows (results, more text) goes on in it. A tool without a result before it didn't finish.
        const lastMsg = restored[restored.length - 1];
        const live = chat.busy && lastMsg?.role === "assistant" ? lastMsg : undefined;
        for (const m of restored) {
          if (m === live) m.streaming = true;
          else if (m.steps) m.steps = m.steps.map((s) => (s.status === "running" ? { ...s, status: "error" as const } : s));
        }
        chat.messages = restored;
      } else if (ev.ev === "turnStart") {
        chat.busy = true;
        chat.phase = "Thinking…";
        chat.thinking = "";
        textAfterTools = false;
      } else if (ev.ev === "request") {
        const round = Number(ev.round ?? 0);
        chat.busy = true;
        chat.phase = round === 0 ? "Thinking…" : `Continuing build (step ${round + 1})…`;
      } else if (ev.ev === "connected") {
        if (!chat.phase || chat.phase.startsWith("Connecting")) {
          chat.phase = "Thinking…";
        }
      } else if (ev.ev === "thinkingStart") {
        chat.phase = "Thinking…";
      } else if (ev.ev === "thinking" && typeof ev.delta === "string") {
        chat.phase = "Thinking…";
        chat.thinking = (chat.thinking + ev.delta).slice(-400);
      } else if (ev.ev === "thinkingEnd") {
        if (chat.busy) chat.phase = "Building…";
      } else if (ev.ev === "toolStart" && typeof ev.name === "string") {
        const id = typeof ev.id === "string" ? ev.id : `t-${Date.now()}`;
        const label = formatToolLabel(ev.name);
        const { list, idx } = ensureStreamingAssistant(chat.messages);
        const cur = list[idx];
        const steps = (cur.steps ?? []).slice();
        if (!steps.some((s) => s.id === id)) {
          steps.push({ id, name: ev.name, label, status: "running" });
        }
        list[idx] = { ...cur, steps };
        chat.messages = list;
        chat.phase = `${label}…`;
        textAfterTools = true;
      } else if (ev.ev === "toolInput" && typeof ev.id === "string") {
        const inp = ev.input && typeof ev.input === "object" ? (ev.input as Record<string, unknown>) : undefined;
        const { list, idx } = ensureStreamingAssistant(chat.messages);
        const cur = list[idx];
        let nextLabel = "";
        const steps = (cur.steps ?? []).map((s) => {
          if (s.id !== ev.id) return s;
          nextLabel = formatToolLabel(s.name, inp);
          return { ...s, label: nextLabel };
        });
        list[idx] = { ...cur, steps };
        chat.messages = list;
        if (nextLabel) chat.phase = `${nextLabel}…`;
      } else if (ev.ev === "toolStatus" && typeof ev.id === "string") {
        const statusText = typeof ev.status === "string" ? ev.status : "";
        const { list, idx } = ensureStreamingAssistant(chat.messages);
        const cur = list[idx];
        const steps = (cur.steps ?? []).map((s) =>
          s.id === ev.id ? { ...s, detail: statusText } : s
        );
        list[idx] = { ...cur, steps };
        chat.messages = list;
        if (statusText) chat.phase = statusText;
      } else if (ev.ev === "toolDone" && typeof ev.id === "string") {
        const ok = ev.ok !== false;
        const detail = !ok && typeof ev.status === "string" ? ev.status : undefined;
        const { list, idx } = ensureStreamingAssistant(chat.messages);
        const cur = list[idx];
        const steps = (cur.steps ?? []).map((s) =>
          s.id === ev.id ? { ...s, status: ok ? ("done" as const) : ("error" as const), detail } : s
        );
        list[idx] = { ...cur, steps };
        chat.messages = list;
      } else if (
        (ev.ev === "text" && typeof ev.delta === "string") ||
        (ev.ev === "delta" && typeof ev.text === "string")
      ) {
        const chunk = ev.ev === "text" ? String(ev.delta) : String(ev.text);
        if (chunk) {
          const { list, idx } = ensureStreamingAssistant(chat.messages);
          const cur = list[idx];
          // A reply written after tool calls is a new paragraph, as the restored history shows it.
          const sep = textAfterTools && cur.text.trim() ? "\n\n" : "";
          textAfterTools = false;
          list[idx] = { ...cur, text: cur.text + sep + chunk };
          chat.messages = list;
          chat.phase = "Writing reply…";
        }
      } else if (ev.ev === "turnEnd" || ev.ev === "done") {
        const stopped = Boolean(ev.stopped);
        const cutOff = !stopped && ev.stopReason === "max_tokens";
        chat.busy = false;
        chat.phase = "";
        chat.thinking = "";
        const msgs = chat.messages.map((m) => {
          if (!m.streaming) return m;
          const fixedSteps = m.steps?.map((s) =>
            s.status === "running" ? { ...s, status: stopped || cutOff ? ("error" as const) : ("done" as const) } : s
          );
          const fallbackText =
            !m.text.trim() && !stopped && !cutOff && fixedSteps && fixedSteps.length > 0
              ? "Done — updated your Sound Canvas."
              : m.text;
          return {
            ...m,
            text: fallbackText,
            streaming: false,
            stopped: stopped || m.stopped,
            steps: fixedSteps,
          };
        });
        if (stopped && (msgs.length === 0 || msgs[msgs.length - 1].role === "user")) {
          msgs.push({ id: `s-${Date.now()}`, role: "system", text: "Stopped." });
        }
        if (cutOff) {
          msgs.push({
            id: `s-${Date.now()}`,
            role: "system",
            text: "The answer was too long and was cut off, so the assistant won't remember it. Ask for it in smaller steps.",
          });
        }
        chat.messages = msgs;
      } else if (ev.ev === "error") {
        chat.busy = false;
        chat.phase = "";
        chat.thinking = "";
        const msgs = chat.messages.map((m) =>
          m.streaming
            ? {
                ...m,
                streaming: false,
                steps: m.steps?.map((s) => (s.status === "running" ? { ...s, status: "error" as const } : s)),
              }
            : m
        );
        if (typeof ev.message === "string" && ev.message) {
          msgs.push({ id: `e-${Date.now()}`, role: "system", text: `Error: ${ev.message}` });
        }
        chat.messages = msgs;
      } else if (ev.ev === "tool" && typeof ev.name === "string") {
        const msgs = chat.messages.slice();
        msgs.push({ id: `t-${Date.now()}`, role: "system", text: `Tool: ${ev.name}` });
        chat.messages = msgs;
      }
      setState({ chat });
    } catch {
      // ignore
    }
  };

  if (isNativeWebView()) {
    postNative({ type: "ready" });
  } else {
    // Browser preview mode fallback (for local Vite dev inspection)
    setState({
      connected: true,
      engineAlive: true,
      status: "compiled OK — preview mode (48000 Hz, 0 in / 2 out)",
      params: [
        { i: 0, name: "Cutoff", min: 120, max: 12000, def: 2200, unit: "Hz", curve: "log", step: 0 },
        { i: 1, name: "Resonance", min: 0.5, max: 10, def: 1.4, unit: "", curve: "linear", step: 0 },
        { i: 2, name: "Detune", min: 0, max: 20, def: 6, unit: "ct", curve: "linear", step: 0 },
        { i: 3, name: "Attack", min: 0.003, max: 1.5, def: 0.015, unit: "s", curve: "log", step: 0 },
        { i: 4, name: "Release", min: 0.02, max: 3.5, def: 0.45, unit: "s", curve: "log", step: 0 },
        { i: 5, name: "Level", min: 0, max: 1, def: 0.6, unit: "", curve: "linear", step: 0 },
      ],
      paramValues: [2200, 1.4, 6, 0.015, 0.45, 0.6, ...new Array(58).fill(0)],
    });
  }
}
