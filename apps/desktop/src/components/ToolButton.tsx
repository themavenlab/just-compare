import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
} from "react";
import { Icon, type IconName } from "./icons";

export function ToolButton({
  label,
  icon,
  description,
  iconOnly,
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  icon?: IconName;
  description: string;
  iconOnly?: boolean;
}) {
  const id = useId();
  const control = useRef<HTMLSpanElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  useLayoutEffect(() => {
    if (!hovered && !focused) return;
    function place() {
      if (!control.current || !tooltip.current) return;
      const source = control.current.getBoundingClientRect();
      const hint = tooltip.current.getBoundingClientRect();
      tooltip.current.style.left = `${Math.max(
        4,
        Math.min(
          source.left + (source.width - hint.width) / 2,
          window.innerWidth - hint.width - 4,
        ),
      )}px`;
      tooltip.current.style.top = `${Math.max(
        4,
        source.bottom + hint.height + 6 <= window.innerHeight - 4
          ? source.bottom + 6
          : source.top - hint.height - 6,
      )}px`;
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [hovered, focused, description]);
  const classes = [className, iconOnly && icon ? "icon-only" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <span
      ref={control}
      className="tool-control"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={() => setFocused(false)}
      tabIndex={props.disabled ? 0 : undefined}
      aria-label={props.disabled ? `${label}: ${description}` : undefined}
    >
      <button
        {...props}
        className={classes || undefined}
        aria-label={props["aria-label"] ?? label}
        aria-describedby={id}
      >
        {icon && <Icon name={icon} className="tool-symbol" />}
        <span className="tool-label">{children ?? label}</span>
      </button>
      <span
        ref={tooltip}
        id={id}
        role="tooltip"
        className="tool-tooltip"
        hidden={!hovered && !focused}
      >
        {description}
      </span>
    </span>
  );
}
