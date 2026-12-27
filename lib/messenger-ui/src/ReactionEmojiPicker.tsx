import { useEffect, useRef, useState, type RefObject } from "react";
import EmojiPicker, { Theme, EmojiStyle } from "emoji-picker-react";

interface ReactionEmojiPickerProps {
  /** Ref to the trigger ("+") button this picker is anchored next to. */
  anchorRef: RefObject<HTMLElement | null>;
  isDark: boolean;
  /** Which edge to hug — right for own messages, left for others. */
  align: "left" | "right";
  onSelect: (emoji: string) => void;
  onClose: () => void;
}

const DESIRED_HEIGHT = 340;
const PICKER_WIDTH = 300;
const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 6;

interface Placement {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** Viewport coordinates for the picker, always fully on screen. */
export function placeReactionPicker(
  anchor: { top: number; bottom: number; left: number; right: number },
  viewport: { width: number; height: number },
  align: "left" | "right",
): Placement {
  const spaceAbove = anchor.top - ANCHOR_GAP - VIEWPORT_MARGIN;
  const spaceBelow =
    viewport.height - anchor.bottom - ANCHOR_GAP - VIEWPORT_MARGIN;
  const above = spaceAbove >= DESIRED_HEIGHT || spaceAbove >= spaceBelow;
  const height = Math.min(
    DESIRED_HEIGHT,
    Math.max(220, above ? spaceAbove : spaceBelow),
    viewport.height - 2 * VIEWPORT_MARGIN,
  );
  const width = Math.min(PICKER_WIDTH, viewport.width - 2 * VIEWPORT_MARGIN);
  const clamp = (value: number, max: number) =>
    Math.max(VIEWPORT_MARGIN, Math.min(value, max - VIEWPORT_MARGIN));
  return {
    top: clamp(
      above ? anchor.top - ANCHOR_GAP - height : anchor.bottom + ANCHOR_GAP,
      viewport.height - height,
    ),
    left: clamp(
      align === "right" ? anchor.right - width : anchor.left,
      viewport.width - width,
    ),
    width,
    height,
  };
}

/**
 * Full categorized/searchable emoji grid opened from a message's "+" more-
 * reactions button (Teams-style — the compact toolbar only shows a few quick
 * emoji directly; this is the rest of the library).
 *
 * Uses viewport-fixed positioning so the scrolling message list cannot clip
 * it, while staying a DOM child of the toolbar so outside-click handling of
 * the surrounding messenger window still treats it as inside.
 */
export function ReactionEmojiPicker({
  anchorRef,
  isDark,
  align,
  onSelect,
  onClose,
}: ReactionEmojiPickerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);

  useEffect(() => {
    function measure() {
      const anchor = anchorRef.current;
      if (!anchor) return;
      setPlacement(
        placeReactionPicker(
          anchor.getBoundingClientRect(),
          { width: window.innerWidth, height: window.innerHeight },
          align,
        ),
      );
    }
    measure();
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", measure, true);
    };
  }, [anchorRef, align]);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [onClose]);

  return (
    <div
      ref={rootRef}
      style={{
        position: "fixed",
        top: placement?.top ?? 0,
        left: placement?.left ?? 0,
        width: placement?.width ?? PICKER_WIDTH,
        background: "hsl(var(--card))",
        border: "1px solid hsl(var(--border))",
        borderRadius: 12,
        boxShadow: "0 8px 28px rgba(0,0,0,0.18)",
        zIndex: 60,
        overflow: "hidden",
        // Hide until we've measured the anchor so it never flashes in the
        // wrong spot before flipping.
        visibility: placement ? "visible" : "hidden",
      }}
    >
      <EmojiPicker
        onEmojiClick={(data) => onSelect(data.emoji)}
        theme={isDark ? Theme.DARK : Theme.LIGHT}
        emojiStyle={EmojiStyle.NATIVE}
        width="100%"
        height={placement?.height ?? DESIRED_HEIGHT}
        previewConfig={{ showPreview: false }}
        searchPlaceholder="Search emoji"
        lazyLoadEmojis
      />
    </div>
  );
}
