import { useEffect, type RefObject } from "react";

export function useDisclosureDismissal(
  ref: RefObject<HTMLElement | null>,
  selector = "details",
) {
  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      const menu =
        event.target instanceof Element
          ? event.target.closest<HTMLDetailsElement>(selector)
          : null;
      if (!menu?.open) return;
      event.preventDefault();
      menu.open = false;
      menu.querySelector("summary")?.focus({ preventScroll: true });
    }
    function closeOutside(event: PointerEvent | FocusEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      container
        ?.querySelectorAll<HTMLDetailsElement>(selector)
        .forEach((menu) => {
          if (menu.open && !menu.contains(target)) menu.open = false;
        });
    }
    // DOM bubbling also reaches disclosure content rendered through a portal.
    container.addEventListener("keydown", closeOnEscape);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      container.removeEventListener("keydown", closeOnEscape);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [ref, selector]);
}
