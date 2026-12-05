import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { plainPath } from "../app/workbench";
import { Icon } from "./icons";

const MAX_RECENT = 20;

/** Path field with a recent-path dropdown shared by file and folder inputs. */
export function PathInput({
  kind,
  side,
  value,
  recent,
  disabled,
  onPathChange,
  onChoose,
  onSaveHistory,
}: {
  kind: "file" | "folder";
  side: "left" | "right" | "base";
  value: string;
  recent: string[];
  disabled: boolean;
  onPathChange: (path: string) => void;
  onChoose: (path: string) => void;
  /** Enables per-path removal and clearing; omitted lists are read-only. */
  onSaveHistory?: (paths: string[]) => void;
}) {
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [index, setIndex] = useState(-1);
  const [anchor, setAnchor] = useState<{
    left: number;
    width: number;
    maxHeight: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const noun = kind === "file" ? "files" : "folders";
  const display = kind === "folder" ? plainPath(value) : value;
  const matches = recent
    .filter((path) =>
      plainPath(path).toLocaleLowerCase().includes(filter.toLocaleLowerCase()),
    )
    .slice(0, MAX_RECENT);
  const active = index >= 0 && index < matches.length ? index : -1;

  // Fixed positioning keeps the list visible above clipped, compact pane rows.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!field.current) return;
      const bounds = field.current.getBoundingClientRect();
      const below = Math.max(0, window.innerHeight - bounds.bottom - 6);
      const above = Math.max(0, bounds.top - 6);
      const upward = below < 200 && above > below;
      const width = Math.min(
        Math.max(bounds.width, 240),
        window.innerWidth - 8,
      );
      setAnchor({
        left: Math.max(4, Math.min(bounds.left, window.innerWidth - width - 4)),
        width,
        maxHeight: Math.floor(upward ? above : below),
        ...(upward
          ? { bottom: window.innerHeight - bounds.top + 2 }
          : { top: bounds.bottom + 2 }),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!open || active < 0 || !list.current) return;
    const highlighted = document.getElementById(`${id}-${active}`);
    if (!highlighted) return;
    const bounds = highlighted.getBoundingClientRect();
    const viewport = list.current.getBoundingClientRect();
    if (bounds.top < viewport.top)
      list.current.scrollTop += Math.floor(bounds.top - viewport.top);
    else if (bounds.bottom > viewport.bottom)
      list.current.scrollTop += Math.ceil(bounds.bottom - viewport.bottom);
  }, [open, active, id]);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !container.current?.contains(event.target)
      )
        setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function show(next: boolean) {
    setOpen(next);
    setFilter("");
    setIndex(-1);
  }
  function select(path: string) {
    show(false);
    onChoose(path);
  }
  function move(delta: number) {
    if (!open) {
      show(true);
      if (delta > 0 && recent.length) setIndex(0);
      return;
    }
    if (!matches.length) return;
    setIndex((prior) =>
      Math.max(
        0,
        Math.min(matches.length - 1, (prior < 0 ? -1 : prior) + delta),
      ),
    );
  }
  return (
    <div
      className="path-input"
      ref={container}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) show(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          show(false);
          input.current?.focus({ preventScroll: true });
          event.stopPropagation();
        }
      }}
    >
      <div className="path-input-field" ref={field}>
        <input
          ref={input}
          role="combobox"
          aria-label={`${side} path`}
          aria-expanded={open}
          aria-controls={id}
          aria-autocomplete="list"
          aria-activedescendant={
            open && active >= 0 ? `${id}-${active}` : undefined
          }
          name={`${side}-path`}
          autoComplete="off"
          spellCheck={false}
          placeholder={`Choose a ${kind} or paste its path...`}
          value={display}
          disabled={disabled}
          onChange={(event) => {
            if (open) {
              setFilter(event.target.value);
              setIndex(-1);
            }
            onPathChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              move(event.key === "ArrowDown" ? 1 : -1);
            } else if (event.key === "Enter") {
              event.preventDefault();
              const highlighted = open ? matches[active] : undefined;
              if (highlighted !== undefined) select(highlighted);
              else if (kind === "folder" || display) select(display);
            }
          }}
        />
        <button
          type="button"
          className="path-input-toggle"
          aria-label={`Recent ${side} ${noun}`}
          title={`Show recently opened ${noun}`}
          aria-expanded={open}
          aria-controls={id}
          disabled={disabled}
          onClick={() => {
            show(!open);
            input.current?.focus({ preventScroll: true });
          }}
        >
          <Icon name="chevronDown" />
        </button>
      </div>
      {open && (
        <div
          className="path-history"
          style={
            anchor
              ? {
                  ...anchor,
                }
              : { visibility: "hidden" }
          }
        >
          <div
            ref={list}
            role="listbox"
            aria-label={`Recent ${side} ${noun}`}
            id={id}
          >
            {matches.map((path, position) => (
              <div className="path-history-row" key={path}>
                <div
                  role="option"
                  id={`${id}-${position}`}
                  aria-selected={active === position}
                  title={plainPath(path)}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setIndex(position)}
                  onClick={() => select(path)}
                >
                  {plainPath(path)}
                </div>
                {onSaveHistory && (
                  <button
                    type="button"
                    aria-label={`Remove recent ${kind} ${path}`}
                    title={`Remove from history; the ${kind} is not deleted`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() =>
                      onSaveHistory(recent.filter((item) => item !== path))
                    }
                  >
                    <Icon name="close" />
                  </button>
                )}
              </div>
            ))}
          </div>
          {!matches.length && (
            <p className="path-history-empty">
              {recent.length
                ? `No recent ${noun} match.`
                : `No recent ${noun}.`}
            </p>
          )}
          {onSaveHistory && (
            <button
              type="button"
              className="path-history-clear"
              disabled={!recent.length || disabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSaveHistory([])}
            >
              Clear {kind} history
            </button>
          )}
        </div>
      )}
    </div>
  );
}
