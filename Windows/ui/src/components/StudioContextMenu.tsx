import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type StudioContextMenuItem =
  | { type: "separator" }
  | { type: "header"; label: string }
  | {
      type?: "action";
      label: string;
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    };

interface MenuState {
  x: number;
  y: number;
  items: StudioContextMenuItem[];
}

type Listener = (state: MenuState | null) => void;
const listeners = new Set<Listener>();

export function openStudioContextMenu(
  x: number,
  y: number,
  items: StudioContextMenuItem[]
) {
  const next: MenuState = { x, y, items };
  listeners.forEach((fn) => fn(next));
}

export function closeStudioContextMenu() {
  listeners.forEach((fn) => fn(null));
}

/**
 * Global custom hardware context menu for Universal Studio.
 * - Suppresses the default WebView2 browser menu (Back/Refresh/Print/More tools)
 *   everywhere except editable text inputs/textareas (where Cut/Copy/Paste belong).
 * - Renders viewport-clamped dark hardware menus triggered via openStudioContextMenu().
 */
export function StudioContextMenuLayer() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onState: Listener = (next) => {
      setMenu(next);
      if (next) setPos({ left: next.x, top: next.y });
    };
    listeners.add(onState);
    return () => {
      listeners.delete(onState);
    };
  }, []);

  // Globally block default Edge/WebView2 right-click menu outside editable fields
  useEffect(() => {
    const onGlobalContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        const editable = target.closest(
          "input, textarea, [contenteditable='true'], .code-editor"
        );
        if (editable) return;
      }
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onGlobalContextMenu);
    return () => window.removeEventListener("contextmenu", onGlobalContextMenu);
  }, []);

  // Close on outside click, Escape, scroll/wheel, or window blur
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      setMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    const onDismiss = () => setMenu(null);

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("wheel", onDismiss, true);
    window.addEventListener("blur", onDismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("wheel", onDismiss, true);
      window.removeEventListener("blur", onDismiss);
    };
  }, [menu]);

  // Clamp menu strictly inside the viewport once measured
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setPos({
      left: Math.min(Math.max(pad, menu.x), maxLeft),
      top: Math.min(Math.max(pad, menu.y), maxTop),
    });
  }, [menu]);

  if (!menu) return null;

  return (
    <div
      ref={menuRef}
      className="studio-ctx-menu"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map((item, idx) => {
        if (item.type === "separator") {
          return <div key={`sep-${idx}`} className="studio-ctx-sep" role="separator" />;
        }
        if (item.type === "header") {
          return (
            <div key={`hdr-${idx}`} className="studio-ctx-head">
              {item.label}
            </div>
          );
        }
        return (
          <button
            key={`act-${idx}-${item.label}`}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            className={`studio-ctx-item${item.danger ? " danger" : ""}`}
            onClick={() => {
              setMenu(null);
              item.onSelect();
            }}
          >
            <span>{item.label}</span>
            {item.hint && <span className="studio-ctx-hint">{item.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}
