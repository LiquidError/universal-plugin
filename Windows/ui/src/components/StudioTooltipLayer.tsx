import { useEffect, useState } from "react";

interface TooltipState {
  text: string;
  x: number;
  y: number;
  placement: "top" | "bottom";
}

/**
 * Global custom hardware tooltip layer.
 * Intercepts any hovered element with a `title` or `data-tip` attribute, temporarily suppresses
 * the native browser/OS gray tooltip box while hovered (restoring `title` on leave so React props
 * stay in sync), and renders a matching dark Universal Studio tooltip clamped inside the viewport.
 */
export function StudioTooltipLayer() {
  const [tip, setTip] = useState<TooltipState | null>(null);

  useEffect(() => {
    let timer: number | null = null;
    let activeEl: HTMLElement | null = null;
    let stashedTitle: string | null = null;

    const restoreActive = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      // A title set since is newer: a click on the element can have changed it
      if (activeEl && stashedTitle !== null && !activeEl.hasAttribute("title")) {
        activeEl.setAttribute("title", stashedTitle);
      }
      activeEl = null;
      stashedTitle = null;
      setTip(null);
    };

    const onPointerOver = (e: PointerEvent) => {
      const raw = e.target as HTMLElement | null;
      const target = raw?.closest<HTMLElement>("[title], [data-tip]") ?? null;
      if (target === activeEl) return;

      restoreActive();
      if (!target) return;

      const text = (target.getAttribute("title") || target.getAttribute("data-tip") || "").trim();
      if (!text) return;

      activeEl = target;
      if (target.hasAttribute("title")) {
        stashedTitle = target.getAttribute("title");
        target.removeAttribute("title");
      }

      timer = window.setTimeout(() => {
        if (!activeEl || !document.body.contains(activeEl)) return;
        const rect = activeEl.getBoundingClientRect();
        const estW = Math.min(280, Math.max(80, text.length * 6.5 + 22));
        const margin = 10;
        const centerX = rect.left + rect.width * 0.5;
        const clampedX = Math.max(
          margin + estW * 0.5,
          Math.min(window.innerWidth - margin - estW * 0.5, centerX)
        );
        const preferBottom = rect.top < 46;
        setTip({
          text,
          x: clampedX,
          y: preferBottom ? rect.bottom + 8 : rect.top - 8,
          placement: preferBottom ? "bottom" : "top",
        });
      }, 240);
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!activeEl) return;
      const related = e.relatedTarget as Node | null;
      if (related && activeEl.contains(related)) return;
      restoreActive();
    };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    window.addEventListener("pointerdown", restoreActive, true);
    window.addEventListener("wheel", restoreActive, true);
    window.addEventListener("keydown", restoreActive, true);
    window.addEventListener("blur", restoreActive);

    return () => {
      restoreActive();
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      window.removeEventListener("pointerdown", restoreActive, true);
      window.removeEventListener("wheel", restoreActive, true);
      window.removeEventListener("keydown", restoreActive, true);
      window.removeEventListener("blur", restoreActive);
    };
  }, []);

  if (!tip) return null;

  return (
    <div
      className={`studio-tooltip ${tip.placement}`}
      style={{ left: `${tip.x}px`, top: `${tip.y}px` }}
      role="tooltip"
    >
      {tip.text}
    </div>
  );
}
