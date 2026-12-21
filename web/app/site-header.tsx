"use client";

import Link from "next/link";

const repo = "https://github.com/kingjethro999/zyrk";

export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 32 32" fill="none">
        <path d="M7 9h18v4L13 23h12" />
        <path d="M7 23h4" />
      </svg>
    </span>
  );
}

export function SiteHeader({ active }: { active?: "home" | "docs" }) {
  function openPalette() {
    window.dispatchEvent(new CustomEvent("zyrk:open-palette"));
  }

  return (
    <div className="nav-rail">
      <header className="site-header">
        <Link className="brand" href="/" aria-label="Zyrk home">
          <BrandMark />
          <span>zyrk</span>
          <span className="release-chip">PRE-RELEASE</span>
        </Link>
        <nav className="site-nav" aria-label="Main navigation">
          <Link href="/" aria-current={active === "home" ? "page" : undefined}>
            Overview
          </Link>
          <Link href="/#features">Features</Link>
          <Link href="/#comparison">Compare</Link>
          <Link
            href="/docs"
            aria-current={active === "docs" ? "page" : undefined}
          >
            Docs
          </Link>
        </nav>
        <div className="header-actions">
          <button
            type="button"
            className="header-search-btn"
            onClick={openPalette}
            aria-label="Open command palette"
          >
            <span>Search</span>
            <kbd>⌘K</kbd>
          </button>
          <a
            className="github-link"
            href={repo}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Zyrk on GitHub"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="currentColor"
                d="M12 .9a11.1 11.1 0 0 0-3.51 21.63c.56.1.76-.24.76-.54v-2.08c-3.1.67-3.76-1.32-3.76-1.32-.51-1.29-1.24-1.63-1.24-1.63-1.01-.69.08-.68.08-.68 1.12.08 1.71 1.15 1.71 1.15 1 .1.76 2.74 4.5 1.83.1-.72.39-1.22.71-1.5-2.48-.28-5.09-1.24-5.09-5.53 0-1.22.44-2.21 1.15-2.99-.12-.28-.5-1.42.11-2.96 0 0 .94-.3 3.05 1.14a10.6 10.6 0 0 1 5.55 0c2.11-1.44 3.04-1.14 3.04-1.14.61 1.54.23 2.68.12 2.96.71.78 1.14 1.77 1.14 2.99 0 4.3-2.62 5.25-5.11 5.52.4.35.76 1.03.76 2.08v3.08c0 .3.2.65.77.54A11.1 11.1 0 0 0 12 .9Z"
              />
            </svg>
          </a>
          <Link className="header-cta" href="/#get-started">
            Get started <span aria-hidden="true">↗</span>
          </Link>
        </div>
      </header>
    </div>
  );
}
