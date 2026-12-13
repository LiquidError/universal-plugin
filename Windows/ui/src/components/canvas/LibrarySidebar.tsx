import { useEffect, useMemo, useState } from "react";
import {
  PanelLeftClose,
  Play,
  Plus,
  Search,
  Square,
  Trash2,
  Volume2,
} from "lucide-react";
import {
  deleteSavedCanvasPreset,
  loadCanvasPreset,
  LIBRARY_FULL,
  saveCurrentCanvasPreset,
  useCanvasLibrary,
} from "../../canvas/canvasStore";
import {
  browseSampleFolder,
  importMediaFromPath,
  previewSampleFile,
  requestSampleRoots,
  scanSampleFolder,
  stopSamplePreview,
  useStudioState,
} from "../../bridge";

export type LibraryTab = "canvases" | "samples";

interface LibrarySidebarProps {
  activeTab: LibraryTab;
  onTabChange: (tab: LibraryTab) => void;
  targetSampleNodeId?: string;
  onClose: () => void;
  onLoaded?: () => void;
}

const SAMPLE_FILTERS = [
  { id: "all", label: "All" },
  { id: "kick", label: "Kick" },
  { id: "snare", label: "Snare" },
  { id: "hat", label: "Hat" },
  { id: "perc", label: "Perc" },
  { id: "bass", label: "Bass" },
  { id: "loop", label: "Loop" },
] as const;

type SampleFilterId = (typeof SAMPLE_FILTERS)[number]["id"];

function matchesCategory(name: string, group: string, relPath: string, cat: SampleFilterId): boolean {
  if (cat === "all") return true;
  const hay = `${name} ${group} ${relPath}`.toLowerCase();
  if (cat === "kick") return /kick|bd\b|808|909|boom|subkick/.test(hay);
  if (cat === "snare") return /snare|sd\b|clap|rim/.test(hay);
  if (cat === "hat") return /hat|hh\b|hihat|cym|ride|crash|shaker/.test(hay);
  if (cat === "perc") return /perc|tom|conga|bongo|clave|cowbell|wood|zap|fx|hit/.test(hay);
  if (cat === "bass") return /bass|sub|reese|808/.test(hay);
  if (cat === "loop") return /loop|bpm|break|top|groove|drum/.test(hay);
  return true;
}

export function LibrarySidebar({
  activeTab,
  onTabChange,
  targetSampleNodeId,
  onClose,
  onLoaded,
}: LibrarySidebarProps) {
  const studio = useStudioState();
  const presets = useCanvasLibrary();
  const [saveName, setSaveName] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [sampleQuery, setSampleQuery] = useState("");
  const [sampleCat, setSampleCat] = useState<SampleFilterId>("all");
  const [hideLocked, setHideLocked] = useState(true);
  const [rootsRequested, setRootsRequested] = useState(false);

  useEffect(() => {
    if (activeTab === "samples" && !rootsRequested) {
      setRootsRequested(true);
      requestSampleRoots(true);
    }
  }, [activeTab, rootsRequested]);

  const userSaved = presets.filter((p) => !p.builtIn);
  const builtIns = presets.filter((p) => p.builtIn);

  const lockedCount = useMemo(
    () => studio.sampleLibrary.files.filter((f) => f.locked).length,
    [studio.sampleLibrary.files]
  );

  const filteredSamples = useMemo(() => {
    const q = sampleQuery.trim().toLowerCase();
    return studio.sampleLibrary.files.filter((f) => {
      if (hideLocked && f.locked) return false;
      if (!matchesCategory(f.name, f.group, f.relPath, sampleCat)) return false;
      if (!q) return true;
      return (
        f.name.toLowerCase().includes(q) ||
        f.group.toLowerCase().includes(q) ||
        f.relPath.toLowerCase().includes(q)
      );
    });
  }, [studio.sampleLibrary.files, sampleQuery, sampleCat, hideLocked]);

  const visibleSamples = filteredSamples.slice(0, 220);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const saved = saveCurrentCanvasPreset(saveName || `My Canvas ${userSaved.length + 1}`);
    setSaveError(saved ? "" : LIBRARY_FULL);
    if (!saved) return;
    setSaveName("");
    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 1800);
  };

  const preview = studio.samplePreview;

  return (
    <aside className="canvas-palette canvas-library-sidebar" aria-label="Canvas & Sample Library">
      <div className="canvas-palette-head">
        <span className="library-head-title">
          <span>{activeTab === "canvases" ? "LIBRARY" : "SAMPLES"}</span>
        </span>
        <button
          type="button"
          className="palette-toggle-btn"
          title="Close Library"
          onClick={onClose}
        >
          <PanelLeftClose size={13} />
        </button>
      </div>

      {/* Mode Switcher: Canvases | Samples */}
      <div className="library-mode-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "canvases"}
          className={`library-mode-tab${activeTab === "canvases" ? " active" : ""}`}
          onClick={() => onTabChange("canvases")}
        >
          <span>Canvases</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "samples"}
          className={`library-mode-tab${activeTab === "samples" ? " active" : ""}`}
          onClick={() => onTabChange("samples")}
        >
          <span>Samples</span>
        </button>
      </div>

      {activeTab === "canvases" ? (
        <>
          <form className="library-save-box" onSubmit={handleSave}>
            <input
              type="text"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="Name current canvas…"
              maxLength={44}
            />
            <button type="submit" title="Save current multi-section canvas into Library">
              <span>{savedNotice ? "Saved" : "Save"}</span>
            </button>
          </form>
          {saveError && (
            <div className="csample-status error" role="alert">
              <span>{saveError}</span>
            </div>
          )}

          <div className="canvas-palette-scroll">
            <div className="palette-group">
              <div className="palette-group-title">
                Your Saved ({userSaved.length})
              </div>
              {userSaved.length === 0 ? (
                <div className="library-empty-note">
                  Save any canvas above to keep your beats, kits, and section maps here.
                </div>
              ) : (
                userSaved.map((p) => (
                  <div key={p.id} className="library-preset-card">
                    <button
                      type="button"
                      className="library-preset-main"
                      onClick={() => {
                        loadCanvasPreset(p);
                        onLoaded?.();
                      }}
                    >
                      <div className="palette-item-label">{p.name}</div>
                      <div className="palette-item-desc">{p.desc}</div>
                    </button>
                    <button
                      type="button"
                      className="library-preset-del"
                      title="Delete saved preset"
                      onClick={() => deleteSavedCanvasPreset(p.id)}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="palette-group">
              <div className="palette-group-title">
                Starter Presets
              </div>
              {builtIns.map((p) => (
                <div key={p.id} className="library-preset-card">
                  <button
                    type="button"
                    className="library-preset-main"
                    onClick={() => {
                      loadCanvasPreset(p);
                      onLoaded?.();
                    }}
                  >
                    <div className="palette-item-label">{p.name}</div>
                    <div className="palette-item-desc">{p.desc}</div>
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="palette-tip">
            Click a canvas to load it. Studio asks first if it would replace one of your own.
          </div>
        </>
      ) : (
        <>
          {/* Load Folder + Quick Detected Ableton Roots */}
          <div className="sample-lib-controls">
            <button
              type="button"
              className="sample-load-folder-btn"
              onClick={() => browseSampleFolder()}
              title="Pick any sample folder (Ableton Packs, Drum Kits, Splice, etc.)"
            >
              <span>Load Folder…</span>
            </button>

            {studio.sampleRoots.length > 0 && (
              <div className="sample-roots-row">
                {studio.sampleRoots.map((r) => {
                  const isActive = studio.sampleLibrary.folder === r.path;
                  return (
                    <button
                      key={r.path}
                      type="button"
                      className={`sample-root-chip${isActive ? " active" : ""}`}
                      title={r.path}
                      onClick={() => scanSampleFolder(r.path)}
                    >
                      {r.label}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="sample-search-box">
              <Search size={11} />
              <input
                type="text"
                value={sampleQuery}
                onChange={(e) => setSampleQuery(e.target.value)}
                placeholder="Search kicks, 808, loops…"
              />
            </div>

            <div className="sample-cat-row">
              {SAMPLE_FILTERS.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  className={`sample-cat-pill${sampleCat === cat.id ? " active" : ""}`}
                  onClick={() => setSampleCat(cat.id)}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          {/* Live Audition Waveform Deck */}
          {preview && (preview.name || preview.error) && (
            <div className={`sample-preview-deck${preview.error ? " error" : ""}`}>
              <div className="sample-preview-head">
                <Volume2 size={11} className={preview.playing ? "active-icon" : ""} />
                <span className="sample-preview-name" title={preview.name}>
                  {preview.name}
                </span>
                {preview.durationSec > 0 && (
                  <span className="sample-preview-meta">{preview.durationSec.toFixed(2)}s</span>
                )}
                {preview.playing && (
                  <button
                    type="button"
                    className="sample-preview-stop"
                    onClick={() => stopSamplePreview()}
                    title="Stop preview"
                  >
                    <Square size={9} />
                  </button>
                )}
              </div>
              {preview.error ? (
                <div className="sample-preview-err">{preview.error}</div>
              ) : (
                preview.peaks.length > 0 && (
                  <div className="sample-wave-bars" aria-hidden="true">
                    {preview.peaks.map((pk, idx) => (
                      <span
                        key={idx}
                        style={{ height: `${Math.max(12, Math.round(pk * 100))}%` }}
                      />
                    ))}
                  </div>
                )
              )}
            </div>
          )}

          {/* Scanned Sample List */}
          <div className="canvas-palette-scroll sample-lib-list">
            {studio.sampleLibrary.folder && (
              <div className="sample-folder-caption" title={studio.sampleLibrary.folder}>
                <span>
                  {studio.sampleLibrary.folderName || studio.sampleLibrary.folder} ·{" "}
                  {filteredSamples.length} playable
                </span>
                {lockedCount > 0 && (
                  <button
                    type="button"
                    className="sample-locked-toggle"
                    onClick={() => setHideLocked((v) => !v)}
                    title="Ableton Live Factory Pack .aif ('able') files are DRM-protected for Ableton Live only. Consolidate/Export as WAV in Ableton to use them in VSTs."
                  >
                    {hideLocked ? `${lockedCount} Live-locked hidden` : `Hide ${lockedCount} locked`}
                  </button>
                )}
              </div>
            )}

            {visibleSamples.length === 0 ? (
              <div className="library-empty-note">
                {studio.sampleLibrary.files.length === 0
                  ? "Click Load Folder… or pick an Ableton root above to browse and preview your samples."
                  : lockedCount === studio.sampleLibrary.files.length && hideLocked
                  ? `All ${lockedCount} files in this folder are Ableton DRM-locked Pack .aif files. Try Core Library, User Library, or any WAV/FLAC/MP3 folder (or Consolidate a clip in Ableton to WAV).`
                  : "No samples match that search/filter."}
              </div>
            ) : (
              visibleSamples.map((item) => {
                const isPreviewing = preview?.playing && preview.key === item.fullPath;
                return (
                  <div
                    key={item.fullPath}
                    className={`sample-row${isPreviewing ? " playing" : ""}${item.locked ? " locked" : ""}`}
                  >
                    <button
                      type="button"
                      className="sample-row-play"
                      disabled={item.locked}
                      title={
                        item.locked
                          ? "Protected Ableton Pack file (.aif 'able')"
                          : isPreviewing
                          ? "Stop preview"
                          : "Preview sample through Ableton"
                      }
                      onClick={() => {
                        if (isPreviewing) {
                          stopSamplePreview();
                        } else {
                          previewSampleFile({ path: item.fullPath });
                        }
                      }}
                    >
                      {isPreviewing ? <Square size={9} /> : <Play size={10} />}
                    </button>
                    <button
                      type="button"
                      className="sample-row-info"
                      disabled={item.locked}
                      title={item.locked ? "Protected Ableton Pack file (.aif 'able'): Consolidate/Export it as WAV in Ableton to use it" : `${item.relPath} — click to audition`}
                      onClick={() => previewSampleFile({ path: item.fullPath })}
                    >
                      <span className="sample-row-name">
                        {item.name.replace(/\.[^.]+$/, "")}
                      </span>
                      <span className="sample-row-sub">
                        {item.locked ? "Live Pack (protected)" : `${item.group} · ${item.ext.replace(".", "").toUpperCase()}`}
                      </span>
                    </button>
                    {!item.locked && (
                      <button
                        type="button"
                        className="sample-row-use"
                        title={
                          targetSampleNodeId
                            ? "Load into selected Sample Drop card"
                            : "Use on Canvas (loads into Sample Drop)"
                        }
                        onClick={() =>
                          importMediaFromPath(item.fullPath, targetSampleNodeId ?? "", false)
                        }
                      >
                        <Plus size={10} />
                        <span>Use</span>
                      </button>
                    )}
                  </div>
                );
              })
            )}

            {filteredSamples.length > visibleSamples.length && (
              <div className="library-empty-note">
                Showing {visibleSamples.length} of {filteredSamples.length} — type above to narrow.
              </div>
            )}
          </div>

          <div className="palette-tip">
            Click any sample to preview through Ableton. Click <b>Use</b> to load it onto Canvas.
          </div>
        </>
      )}
    </aside>
  );
}
