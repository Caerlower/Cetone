/**
 * Cetone marketing — light SaaS surface.
 * Hero stays visible by default; motion only adds lift (never opacity:0).
 */

import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useEffect, useRef, useState } from "react";

gsap.registerPlugin(ScrollTrigger);

type LandingProps = {
  onOpenWallet: () => void;
};

const FAQ: Array<{ q: string; a: string }> = [
  {
    q: "What is Cetone?",
    a: "A Cardano Preprod wallet with two accounts from one seed. Everyday handles fees and apps. Protected holds long-term funds behind a quantum-safe signature.",
  },
  {
    q: "Is Everyday quantum-safe?",
    a: "No. Only Protected requires the quantum-safe signature. Everyday stays classical on purpose so fees, staking, and dApps still work.",
  },
  {
    q: "Why do Protected sends cost more?",
    a: "Each Protected spend carries a large on-chain signature. On Preprod that is about 1.26 ADA versus about 0.17 ADA for Everyday.",
  },
  {
    q: "Can Protected connect to dApps?",
    a: "No. Protected is a script address. Only Everyday connects through the CIP-30 browser extension.",
  },
  {
    q: "Is this ready for mainnet?",
    a: "No. This is unaudited Preprod software. Do not use mainnet funds.",
  },
  {
    q: "What else can I do?",
    a: "Swap orders, vesting streams and payroll, payment request links, Everyday staking, and chat intents that fill a confirmation card but never auto-sign.",
  },
];

export function Landing({ onOpenWallet }: LandingProps) {
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const rootRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, "");
    if (hash && hash !== "wallet" && hash !== "top") {
      requestAnimationFrame(() => {
        document.getElementById(hash)?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    const stage = stageRef.current;
    if (!root || !stage) return;

    document.documentElement.style.overflow = "";
    document.body.style.overflow = "";

    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const ctx = gsap.context(() => {
      if (!reduce) {
        const hero = root.querySelectorAll<HTMLElement>("[data-hero-anim]");
        gsap.from(hero, {
          y: 16,
          duration: 0.65,
          stagger: 0.07,
          ease: "power3.out",
          clearProps: "transform",
        });

        gsap.fromTo(
          stage,
          { rotateX: 28, scale: 0.94, y: 72 },
          {
            rotateX: 0,
            scale: 1,
            y: 0,
            ease: "none",
            scrollTrigger: {
              trigger: stage,
              start: "top 88%",
              end: "center 52%",
              scrub: 0.55,
            },
          },
        );

        gsap.utils.toArray<HTMLElement>("[data-reveal]", root).forEach((section) => {
          gsap.from(section, {
            y: 28,
            duration: 0.7,
            ease: "power3.out",
            clearProps: "transform",
            scrollTrigger: {
              trigger: section,
              start: "top 88%",
              toggleActions: "play none none none",
            },
          });
        });
      }

      ScrollTrigger.refresh();
    }, root);

    return () => {
      ctx.revert();
      ScrollTrigger.getAll().forEach((t) => t.kill());
    };
  }, []);

  return (
    <main id="top" ref={rootRef} className="mk-landing">
      <header className="mk-hero-band">
        <div className="mk-glow" aria-hidden="true" />
        <div className="mk-glow-fade" aria-hidden="true" />

        <div className="mk-hero">
          <p className="mk-badge" data-hero-anim>
            Cardano Preprod · Do not use mainnet funds
          </p>
          <h1 className="mk-hero-title" data-hero-anim>
            Two balances.
            <br />
            <span className="mk-hero-accent">One quiet vault.</span>
          </h1>
          <p className="mk-hero-copy" data-hero-anim>
            Everyday for fees, staking, and apps. Protected for long-term holdings
            with a quantum-safe signature on Cardano Preprod.
          </p>
          <div className="mk-hero-actions" data-hero-anim>
            <button type="button" className="mk-btn mk-btn-solid" onClick={onOpenWallet}>
              Open the wallet
            </button>
            <a className="mk-btn mk-btn-ghost" href="#platform">
              See how it works
            </a>
          </div>
        </div>

        <div className="mk-preview-wrap" aria-hidden="true">
          <div className="mk-preview-stage" ref={stageRef}>
            <div className="mk-preview mk-preview-app">
              <aside className="mk-dash-side">
                <div className="mk-dash-brand">
                  <span className="mk-dash-mark" />
                  <span>Cetone</span>
                </div>
                <div className="mk-dash-nav">
                  <span className="is-on">Chat</span>
                  <span>Balances</span>
                  <span>Swap</span>
                  <span>Streams</span>
                  <span>Stake</span>
                  <span>Pay</span>
                  <span>Settings</span>
                </div>
                <div className="mk-dash-foot">
                  <em>Everyday</em>
                  <strong>12.40 ADA</strong>
                </div>
              </aside>
              <div className="mk-dash-main">
                <div className="mk-dash-top">
                  <strong>Chat</strong>
                  <span className="mk-dash-pill">Confirm before sign</span>
                </div>
                <div className="mk-dash-bals">
                  <div className="mk-dash-bal">
                    <span>Everyday</span>
                    <strong>12.40 ADA</strong>
                  </div>
                  <div className="mk-dash-bal is-prot">
                    <span>Protected</span>
                    <strong>250.00 ADA</strong>
                  </div>
                </div>
                <div className="mk-dash-chat">
                  <div className="mk-dash-bubble is-user">
                    Move 50 ADA from Everyday into Protected
                  </div>
                  <div className="mk-dash-bubble is-bot">
                    Ready when you confirm. From Everyday → Protected · 50 ADA
                  </div>
                  <div className="mk-dash-confirm">
                    <p>Confirm and sign</p>
                    <div>
                      <span>Cancel</span>
                      <span className="is-solid">Confirm</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </header>

      <section className="mk-section" id="platform" data-reveal aria-labelledby="platform-heading">
        <div className="mk-section-head">
          <p className="mk-kicker">How it works</p>
          <h2 id="platform-heading" className="mk-h2">
            One seed. Two accounts.
          </h2>
          <p className="mk-lead">
            Secrets stay in this browser tab. A passkey or recovery code derives two
            separate accounts so spending and long-term holding do not share the same risk.
          </p>
        </div>
        <div className="mk-split">
          <article className="mk-panel">
            <p className="mk-panel-label">Everyday</p>
            <h3 className="mk-h3">Spend and connect</h3>
            <p>
              Pays network fees, handles staking, and connects to Preprod dApps.
              Classical signatures on purpose so normal Cardano workflows keep working.
            </p>
          </article>
          <article className="mk-panel mk-panel-accent">
            <p className="mk-panel-label">Protected</p>
            <h3 className="mk-h3">Hold for the long term</h3>
            <p>
              A vault address that only moves funds with a quantum-safe signature.
              Use it when you want holdings behind a harder spend path.
            </p>
          </article>
        </div>
      </section>

      <section className="mk-section mk-section-wide" data-reveal aria-labelledby="tools-heading">
        <div className="mk-section-head">
          <p className="mk-kicker">Product</p>
          <h2 id="tools-heading" className="mk-h2">
            Everything next to chat.
          </h2>
          <p className="mk-lead">
            Swaps, streams, payment requests, and staking sit in one wallet.
            Every move still asks you to confirm before it signs.
          </p>
        </div>
        <div className="mk-feature-grid">
          <article className="mk-feature">
            <div className="mk-feature-visual" aria-hidden="true">
              <div className="mk-mini-row">
                <span>ADA → tUSDM</span>
                <em>Limit</em>
              </div>
              <div className="mk-mini-bar" />
              <div className="mk-mini-row is-muted">
                <span>Fill or cancel anytime</span>
              </div>
            </div>
            <h3>Swap orders</h3>
            <p>Lock ADA in an on-chain limit order. Fill with a solver or cancel anytime.</p>
          </article>
          <article className="mk-feature">
            <div className="mk-feature-visual" aria-hidden="true">
              <div className="mk-mini-stream">
                <span />
                <span />
                <span />
              </div>
              <div className="mk-mini-row is-muted">
                <span>Claimed 40%</span>
                <em>vesting</em>
              </div>
            </div>
            <h3>Linear streams</h3>
            <p>Create vesting schedules, claim over time, reclaim after recovery, or run payroll.</p>
          </article>
          <article className="mk-feature">
            <div className="mk-feature-visual" aria-hidden="true">
              <div className="mk-mini-qr" />
              <div className="mk-mini-row is-muted">
                <span>pay.cetone/…</span>
              </div>
            </div>
            <h3>Payment requests</h3>
            <p>Share a link or QR. Incoming payments are watched for the right amount and reference.</p>
          </article>
          <article className="mk-feature">
            <div className="mk-feature-visual" aria-hidden="true">
              <div className="mk-mini-bubble">send 5 ADA to …</div>
              <div className="mk-mini-row">
                <span className="mk-mini-btn">Confirm</span>
              </div>
            </div>
            <h3>Intent chat</h3>
            <p>Describe what you want in plain language. Cetone fills a confirmation card first.</p>
          </article>
        </div>
      </section>

      <section className="mk-section" id="proof" data-reveal aria-labelledby="proof-heading">
        <div className="mk-section-head">
          <p className="mk-kicker">Measured on Preprod</p>
          <h2 id="proof-heading" className="mk-h2">
            Real transactions, not slogans.
          </h2>
          <p className="mk-lead">
            Sixteen confirmed Preprod transactions cover setup, sends, swaps, stream
            claims, payment requests, and Everyday staking.
          </p>
        </div>
        <ul className="mk-proof-list">
          <li>
            <span>Protected setup</span>
            <span className="mk-mono">1.29 ADA</span>
          </li>
          <li>
            <span>Send from Protected</span>
            <span className="mk-mono">1.26 ADA</span>
          </li>
          <li>
            <span>Everyday move</span>
            <span className="mk-mono">0.17 ADA</span>
          </li>
          <li>
            <span>Swap fill</span>
            <span className="mk-mono">0.23 ADA</span>
          </li>
          <li>
            <span>Stream claim to Protected</span>
            <span className="mk-mono">1.18 ADA</span>
          </li>
        </ul>
        <p className="mk-footnote">
          Also covered by unit tests and local Preprod protocol tests in a fresh clone.
        </p>
      </section>

      <div className="mk-bottom" data-reveal>
        <section className="mk-faq-band" id="faq" aria-labelledby="faq-heading">
          <h2 id="faq-heading" className="mk-faq-title">
            A few things to know.
          </h2>
          <div className="mk-faq">
            {FAQ.map((item, idx) => {
              const open = openFaq === idx;
              return (
                <div key={item.q} className={`mk-faq-item ${open ? "is-open" : ""}`}>
                  <button
                    type="button"
                    className="mk-faq-q"
                    aria-expanded={open}
                    onClick={() => setOpenFaq(open ? null : idx)}
                  >
                    <span className="mk-faq-q-text">{item.q}</span>
                    <span className="mk-faq-toggle" aria-hidden="true">
                      {open ? "−" : "+"}
                    </span>
                  </button>
                  {open && <p className="mk-faq-a">{item.a}</p>}
                </div>
              );
            })}
          </div>
          <p className="mk-faq-more">
            Something else? Open the wallet and try it on Preprod.
          </p>
        </section>

        <section className="mk-cta-band" aria-labelledby="cta-heading">
          <h2 id="cta-heading" className="sr-only">
            Open the wallet
          </h2>
          <div className="mk-cta-row">
            <p className="mk-cta-prompt">Ready for Preprod</p>
            <button type="button" className="mk-cta-go" onClick={onOpenWallet}>
              Open wallet
              <span aria-hidden="true">→</span>
            </button>
          </div>
        </section>

        <footer className="mk-footer-shell">
          <div className="mk-footer-card">
            <div className="mk-footer-grid">
              <div className="mk-footer-brand">
                <div className="mk-footer-logo">
                  <span className="mk-mark" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="mk-wordmark">Cetone</span>
                </div>
                <p className="mk-footer-tag">
                  Two balances, one quiet vault. Everyday for spending. Protected for
                  long-term holdings on Cardano Preprod.
                </p>
                <a
                  className="mk-footer-social"
                  href="https://preprod.cardanoscan.io/transaction/cf271255457dbcd645fa292f57e4653be2419fc7b4aa8b5150446ecb70dc7095"
                  target="_blank"
                  rel="noreferrer"
                >
                  Example Protected send ↗
                </a>
              </div>

              <div className="mk-footer-col">
                <p className="mk-footer-col-title">Product</p>
                <a href="#platform">Platform</a>
                <a href="#proof">Proof</a>
                <button type="button" onClick={onOpenWallet}>
                  Wallet
                </button>
              </div>

              <div className="mk-footer-col">
                <p className="mk-footer-col-title">Company</p>
                <a href="#faq">FAQ</a>
                <a href="#top">Home</a>
              </div>

              <div className="mk-footer-col">
                <p className="mk-footer-col-title">Network</p>
                <span>Cardano Preprod</span>
                <span>Unaudited software</span>
                <span>Browser-only secrets</span>
              </div>
            </div>

            <div className="mk-footer-bar">
              <p className="mk-copy">© 2026 Cetone. All rights reserved.</p>
              <div className="mk-footer-discuss">
                <span>PREPROD ONLY</span>
                <strong>Do not use mainnet funds</strong>
              </div>
            </div>
          </div>
        </footer>
      </div>
    </main>
  );
}
