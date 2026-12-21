"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { docsIndex } from "../lib/docs-index";

type PaletteItem = {
  id: string;
  label: string;
  description: string;
  href: string;
  kind: "Page" | "Docs" | "Command";
};

const baseItems: readonly PaletteItem[] = [
  {
    id: "page-home",
    label: "Overview",
    description: "Home page — shared store model and quick install",
    href: "/",
    kind: "Page",
  },
  {
    id: "page-platforms",
    label: "Platforms",
    description: "Linux, macOS, and Windows support status",
    href: "/#platforms",
    kind: "Page",
  },
  {
    id: "page-comparison",
    label: "Compare managers",
    description: "zyrk vs pnpm, Yarn Berry, and Bun",
    href: "/#comparison",
    kind: "Page",
  },
  {
    id: "page-docs",
    label: "Documentation",
    description: "Complete CLI guide, compatibility, and troubleshooting",
    href: "/docs",
    kind: "Page",
  },
  ...docsIndex.map((entry): PaletteItem => ({
    id: `docs-${entry.id}`,
    label: entry.title,
    description: entry.text.split(/\s+/).slice(0, 8).join(" "),
    href: `/docs#${entry.id}`,
    kind: "Docs",
  })),
  {
    id: "cmd-install",
    label: "zyrk install --frozen-lockfile",
    description: "Install the exact locked dependency graph",
    href: "/docs#commands",
    kind: "Command",
  },
  {
    id: "cmd-approve",
    label: "zyrk approve-builds",
    description: "Review lifecycle build script candidates",
    href: "/docs#script-trust",
    kind: "Command",
  },
  {
    id: "cmd-doctor",
    label: "zyrk doctor",
    description: "Read-only diagnostics for project files and store links",
    href: "/docs#troubleshooting",
    kind: "Command",
  },
  {
    id: "cmd-store",
    label: "zyrk store verify --full",
    description: "Verify cached store objects and realizations",
    href: "/docs#patching-deploy",
    kind: "Command",
  },
  {
    id: "cmd-self-update",
    label: "zyrk self-update",
    description: "Update the CLI from the latest verified GitHub release",
    href: "/docs#getting-started",
    kind: "Command",
  },
];

const shortcuts: readonly { keys: readonly string[]; label: string }[] = [
  { keys: ["⌘K", "Ctrl+K", "/"], label: "Open command palette" },
  { keys: ["g", "h"], label: "Go to overview (/)" },
  { keys: ["g", "d"], label: "Go to documentation (/docs)" },
  { keys: ["g", "c"], label: "Go to commands reference" },
  { keys: ["g", "m"], label: "Go to workspaces & overrides" },
  { keys: ["g", "b"], label: "Go to manager comparison" },
  { keys: ["g", "t"], label: "Go to troubleshooting" },
  { keys: ["j", "k"], label: "Next / previous section" },
  { keys: ["?"], label: "Toggle keyboard shortcuts" },
  { keys: ["Esc"], label: "Close modal" },
];

const gotoMap: Record<string, string> = {
  h: "/",
  d: "/docs",
  c: "/docs#commands",
  m: "/docs#workspaces-overrides",
  b: "/#comparison",
  t: "/docs#troubleshooting",
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function scrollSection(direction: 1 | -1) {
  const sections = Array.from(
    document.querySelectorAll<HTMLElement>("section[id]"),
  );
  if (sections.length === 0) return;
  const currentY = window.scrollY;
  const offset = 128;
  if (direction === 1) {
    const next = sections.find(
      (section) =>
        section.getBoundingClientRect().top + currentY > currentY + offset,
    );
    (next ?? sections[sections.length - 1])?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  } else {
    const previous = [...sections]
      .reverse()
      .find(
        (section) =>
          section.getBoundingClientRect().top + currentY <
          currentY + offset - 60,
      );
    (previous ?? sections[0])?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }
}

export function KeyboardNav() {
  const router = useRouter();
  const [mode, setMode] = useState<"closed" | "palette" | "help">("closed");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const chordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const awaitingGotoRef = useRef(false);

  const filtered = useMemo(() => {
    const words = query
      .trim()
      .toLocaleLowerCase("en")
      .split(/\s+/)
      .filter(Boolean);
    if (words.length === 0) return baseItems;
    return baseItems.filter((item) => {
      const hay =
        `${item.label} ${item.description} ${item.kind}`.toLocaleLowerCase(
          "en",
        );
      return words.every((word) => hay.includes(word));
    });
  }, [query]);

  useEffect(() => {
    if (mode === "palette") {
      inputRef.current?.focus();
    }
  }, [mode]);

  useEffect(() => {
    function clearChord() {
      awaitingGotoRef.current = false;
      if (chordTimerRef.current !== null) {
        clearTimeout(chordTimerRef.current);
        chordTimerRef.current = null;
      }
    }

    function openPalette() {
      clearChord();
      setQuery("");
      setActiveIndex(0);
      setMode("palette");
    }

    function onOpenEvent() {
      openPalette();
    }

    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (mode === "palette") {
          setMode("closed");
        } else {
          openPalette();
        }
        return;
      }

      if (event.key === "Escape" && mode !== "closed") {
        event.preventDefault();
        setMode("closed");
        clearChord();
        return;
      }

      if (mode !== "closed") return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;

      const key = event.key;

      if (awaitingGotoRef.current) {
        clearChord();
        const destination = gotoMap[key.toLowerCase()];
        if (destination) {
          event.preventDefault();
          router.push(destination);
        }
        return;
      }

      if (key === "/") {
        event.preventDefault();
        openPalette();
        return;
      }

      if (key === "?") {
        event.preventDefault();
        setMode("help");
        return;
      }

      if (key === "g") {
        awaitingGotoRef.current = true;
        chordTimerRef.current = setTimeout(() => {
          clearChord();
        }, 800);
        return;
      }

      if (key === "j") {
        event.preventDefault();
        scrollSection(1);
        return;
      }

      if (key === "k") {
        event.preventDefault();
        scrollSection(-1);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("zyrk:open-palette", onOpenEvent);
    return () => {
      clearChord();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("zyrk:open-palette", onOpenEvent);
    };
  }, [mode, router]);

  function selectItem(item: PaletteItem) {
    setMode("closed");
    setQuery("");
    router.push(item.href);
  }

  function onPaletteKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) =>
        filtered.length === 0 ? 0 : (prev + 1) % filtered.length,
      );
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) =>
        filtered.length === 0
          ? 0
          : (prev - 1 + filtered.length) % filtered.length,
      );
    } else if (event.key === "Enter") {
      const target = filtered[activeIndex] ?? filtered[0];
      if (target) {
        event.preventDefault();
        selectItem(target);
      }
    }
  }

  return (
    <>
      <button
        type="button"
        className="kbd-hint"
        onClick={() => setMode("help")}
        aria-label="Show keyboard shortcuts"
      >
        <kbd>?</kbd>
        <span>Shortcuts</span>
      </button>

      {mode === "palette" && (
        <div
          className="kbd-backdrop"
          role="presentation"
          onClick={() => setMode("closed")}
        >
          <div
            className="kbd-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="kbd-palette-head">
              <span className="kbd-key">⌘K</span>
              <input
                ref={inputRef}
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={onPaletteKeyDown}
                placeholder="Jump to page, docs section, or command…"
                aria-label="Search commands and documentation"
                autoComplete="off"
              />
              <button
                type="button"
                className="kbd-key"
                onClick={() => setMode("closed")}
                aria-label="Close command palette"
              >
                Esc
              </button>
            </div>
            <div className="kbd-palette-list" role="listbox">
              {filtered.length > 0 ? (
                filtered.map((item, index) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    className={`kbd-palette-item${index === activeIndex ? " is-active" : ""}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => selectItem(item)}
                  >
                    <div>
                      <strong>{item.label}</strong>
                      <small>{item.description}</small>
                    </div>
                    <span className="kbd-palette-kind">{item.kind}</span>
                  </button>
                ))
              ) : (
                <div className="kbd-palette-empty">
                  No matches for “{query}”.
                </div>
              )}
            </div>
            <div className="kbd-palette-foot">
              <span>↑↓ navigate · Enter open · Esc close</span>
              <span>Try g d, j/k, or ?</span>
            </div>
          </div>
        </div>
      )}

      {mode === "help" && (
        <div
          className="kbd-backdrop"
          role="presentation"
          onClick={() => setMode("closed")}
        >
          <div
            className="kbd-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Keyboard shortcuts"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="kbd-palette-head">
              <strong>Keyboard shortcuts</strong>
              <button
                type="button"
                className="kbd-key"
                style={{ marginLeft: "auto" }}
                onClick={() => setMode("closed")}
                aria-label="Close keyboard shortcuts"
              >
                Esc
              </button>
            </div>
            <div className="kbd-sheet-body">
              {shortcuts.map((row) => (
                <div className="kbd-sheet-row" key={row.label}>
                  <span>{row.label}</span>
                  <span className="kbd-sheet-keys">
                    {row.keys.map((key) => (
                      <kbd key={key} className="kbd-key">
                        {key}
                      </kbd>
                    ))}
                  </span>
                </div>
              ))}
            </div>
            <div className="kbd-palette-foot">
              <span>Shortcuts pause while typing in form fields.</span>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
