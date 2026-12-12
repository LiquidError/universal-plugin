import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";

interface ReplacePatchDialogProps {
  /** What is loaded now and what would take its place. */
  children: ReactNode;
  /** The file the patch is linked to, if any. */
  linked: string | null;
  onKeep: () => void;
  onReplace: () => void;
}

/** Asked before something takes the place of a patch the user made. */
export function ReplacePatchDialog({ children, linked, onKeep, onReplace }: ReplacePatchDialogProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef(onKeep);
  keepRef.current = onKeep;

  useEffect(() => {
    // The box and not a button: the Space that asked may still be down, and would press it.
    const before = document.activeElement as HTMLElement | null;
    boxRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") keepRef.current();
      if (e.key !== "Tab") return;
      // Stay inside: the page behind can still change what is being asked about.
      const buttons = [...(boxRef.current?.querySelectorAll("button") ?? [])];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : (at + 1) % buttons.length;
      e.preventDefault();
      buttons[next]?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, []);

  return (
    <div className="studio-about-scrim" onMouseDown={(e) => e.target === e.currentTarget && onKeep()}>
      <div
        ref={boxRef}
        className="studio-about replace-patch"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="replace-patch-title"
        aria-describedby="replace-patch-text"
        tabIndex={-1}
      >
        <h2 id="replace-patch-title">Replace your patch?</h2>
        <div id="replace-patch-text">
          <p>{children}</p>
          <p>
            {linked
              ? "Its file stays as it is. Edits you haven't saved go to a new file."
              : "Its code is saved to a file in your patches first."}{" "}
            You can open it again under Your Saved Patches in Inspire, with its knobs at their defaults.
          </p>
        </div>
        <div className="replace-patch-actions">
          <Button className="hw-key" onClick={onKeep}>
            Keep my patch
          </Button>
          <Button className="hw-key accent" onClick={onReplace}>
            {linked ? "Replace" : "Save and replace"}
          </Button>
        </div>
      </div>
    </div>
  );
}
