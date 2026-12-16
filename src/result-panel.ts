/**
 * A panel at the bottom of the editor, like the terminal in VS Code: drag its
 * top edge to resize it, and collapse it to its title.
 */
export function setupResultPanel(options: {
  panel: HTMLElement;
  handle: HTMLElement;
  toggle: HTMLButtonElement;
  onResize: () => void;
}) {
  const { panel, handle, toggle, onResize } = options;
  const MIN_HEIGHT = 90;
  const MIN_EDITOR_HEIGHT = 140;
  let height = 220;

  const maxHeight = () =>
    Math.max(
      MIN_HEIGHT,
      (panel.parentElement?.clientHeight ?? 600) - MIN_EDITOR_HEIGHT,
    );

  const setHeight = (next: number) => {
    height = Math.min(maxHeight(), Math.max(MIN_HEIGHT, next));
    panel.style.setProperty("--result-height", `${height}px`);
    handle.setAttribute("aria-valuenow", String(Math.round(height)));
    onResize();
  };

  const setCollapsed = (collapsed: boolean) => {
    panel.classList.toggle("is-collapsed", collapsed);
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.setAttribute(
      "aria-label",
      collapsed ? "Expand result panel" : "Collapse result panel",
    );
    onResize();
  };

  toggle.addEventListener("click", () =>
    setCollapsed(!panel.classList.contains("is-collapsed")),
  );
  panel
    .querySelector(".result-header")
    ?.addEventListener("dblclick", () =>
      setCollapsed(!panel.classList.contains("is-collapsed")),
    );

  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startHeight = height;
    setCollapsed(false);
    const move = (moved: PointerEvent) =>
      setHeight(startHeight + (startY - moved.clientY));
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  });
  handle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    setCollapsed(false);
    setHeight(height + (event.key === "ArrowUp" ? 24 : -24));
  });

  setHeight(height);
  return {
    reveal: () => setCollapsed(false),
    collapse: () => setCollapsed(true),
  };
}
