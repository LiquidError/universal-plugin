import { useEffect, type ReactNode } from "react";
import { X } from "lucide-react";
import { openExternalUrl } from "../bridge";

// Links go through the native bridge (the host opens https:// URLs in the browser).
function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        openExternalUrl(href);
      }}
    >
      {children}
    </a>
  );
}

export function StudioAbout({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="studio-about-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="studio-about" role="dialog" aria-modal="true" aria-label="About Universal Studio" tabIndex={-1}>
        <button type="button" className="studio-about-x" onClick={onClose} aria-label="Close" title="Close (Esc)" autoFocus>
          <X size={14} />
        </button>
        <h2>Universal Studio</h2>
        <p>
          Built on <ExtLink href="https://github.com/inkandswitch/universal-plugin">Universal Plug-In</ExtLink> by{" "}
          <ExtLink href="https://alexwarth.github.io/">Alex Warth</ExtLink> @{" "}
          <ExtLink href="https://www.inkandswitch.com">Ink &amp; Switch</ExtLink>. Its patch API, runtime and DSP library
          run underneath everything here. MIT licensed.
        </p>
        <ul className="studio-about-list">
          <li><strong>Canvas</strong><span>Drag-and-drop modular patching, Beat Grid, Kick/Perc Labs, sample library, Spacebar playback.</span></li>
          <li><strong>Console</strong><span>OLED scope, stereo VU, Ableton Move M1–M8 encoders, Pads &amp; Keys, chord audition, Hold, Panic.</span></li>
          <li><strong>Inspire</strong><span>Built-in synth and effect presets.</span></li>
          <li><strong>Agent</strong><span>Gemini or Claude edits the patch; keys encrypted with Windows DPAPI. Local MCP control.</span></li>
        </ul>
      </div>
    </div>
  );
}
