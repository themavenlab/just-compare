import { useRef, type ReactNode } from "react";
import { Icon } from "./icons";
import { useDisclosureDismissal } from "./useDisclosureDismissal";

export function SourceOptionsMenu({
  side,
  children,
}: {
  side: "left" | "right" | "base";
  children: ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  useDisclosureDismissal(container);
  return (
    <div ref={container}>
      <details className="file-options">
        <summary
          aria-label={`More ${side} file options`}
          title={`More ${side} file options`}
        >
          <Icon name="more" />
          <span className="btn-text">More</span>
        </summary>
        <div
          className="toolbar compact"
          onClick={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest("button")
            ) {
              const menu = event.currentTarget.closest("details");
              menu?.removeAttribute("open");
              menu?.querySelector("summary")?.focus({ preventScroll: true });
            }
          }}
        >
          {children}
        </div>
      </details>
    </div>
  );
}
