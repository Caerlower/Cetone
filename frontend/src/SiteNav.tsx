import { useState } from "react";

export type SiteSurface = "marketing" | "wallet";

type SiteNavProps = {
  surface: SiteSurface;
  onHome: () => void;
  onOpenWallet: () => void;
  onSection: (id: "platform" | "proof" | "faq") => void;
};

export function SiteNav({ surface, onHome, onOpenWallet, onSection }: SiteNavProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <header className="mk-nav-wrap">
      <div className="mk-nav-shell">
        <nav className="mk-nav" aria-label="Main">
          <button
            type="button"
            className="mk-brand"
            onClick={() => {
              setMenuOpen(false);
              onHome();
            }}
          >
            <span className="mk-mark" aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
            </span>
            <span className="mk-wordmark">Cetone</span>
          </button>

          <div className={`mk-nav-links ${menuOpen ? "is-open" : ""}`}>
            <button
              type="button"
              className="mk-nav-link"
              onClick={() => {
                setMenuOpen(false);
                onSection("platform");
              }}
            >
              Platform
            </button>
            <button
              type="button"
              className="mk-nav-link"
              onClick={() => {
                setMenuOpen(false);
                onSection("proof");
              }}
            >
              Proof
            </button>
            <button
              type="button"
              className="mk-nav-link"
              onClick={() => {
                setMenuOpen(false);
                onSection("faq");
              }}
            >
              FAQ
            </button>
            {surface === "wallet" ? (
              <span className="mk-btn mk-btn-solid mk-btn-nav mk-btn-current" aria-current="page">
                Wallet
              </span>
            ) : (
              <button
                type="button"
                className="mk-btn mk-btn-solid mk-btn-nav"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenWallet();
                }}
              >
                Open wallet
              </button>
            )}
          </div>

          <button
            type="button"
            className="mk-menu"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <span />
            <span />
            <span />
          </button>
        </nav>
      </div>
    </header>
  );
}
