// Sponsor dialog: the demo's copy of the app's "Support ByteTable" dialog
// (features/workspaces/components/DonateModal.tsx): same tiers, wording and
// links. Pick an amount, then GitHub Sponsors opens carrying it; Buy Me a
// Coffee (supportkori, BDT) opens its own page to choose there. Shares the
// Download dialog's frame styles (scrim, panel, header, footer).

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { closeSponsor, getSponsorOpen, subscribeSponsor } from "../sponsorDialog";
import { CoffeeIcon } from "./CoffeeIcon";
import "./DownloadDialog.css";
import "./SponsorDialog.css";

const GITHUB_SPONSORS_URL = "https://github.com/sponsors/rezwanul-Haque";
const BUY_ME_A_COFFEE_URL = "https://www.supportkori.com/rezwanul";

const AMOUNTS = [
  { id: "supporter", amount: 3, recurring: false, popular: false },
  { id: "backer", amount: 5, recurring: false, popular: false },
  { id: "sustainer", amount: 10, recurring: true, popular: true },
] as const;
type AmountId = (typeof AMOUNTS)[number]["id"];

function sponsorsUrl(amount: number, recurring: boolean): string {
  const frequency = recurring ? "recurring" : "one-time";
  return `${GITHUB_SPONSORS_URL}?frequency=${frequency}&amount=${amount}`;
}

export function SponsorDialog() {
  const open = useSyncExternalStore(subscribeSponsor, getSponsorOpen);
  const [selectedId, setSelectedId] = useState<AmountId>("backer");
  const dialog = useRef<HTMLDivElement>(null);
  const selected = AMOUNTS.find((a) => a.id === selectedId) ?? AMOUNTS[1];

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && closeSponsor();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="dl-scrim" onPointerDown={(e) => e.target === e.currentTarget && closeSponsor()}>
      <div
        className="dl sp"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-title"
        tabIndex={-1}
        ref={dialog}
      >
        <header className="dl-head">
          <span className="sp-cup demo-coffee-host">
            <CoffeeIcon size={26} />
          </span>
          <div>
            <h2 id="sp-title">Support ByteTable</h2>
            <p>
              Free and open source, with no pro tier and no subscription. Donations keep it that
              way.
            </p>
          </div>
          <button type="button" className="dl-close" aria-label="Close" onClick={closeSponsor}>
            <span className="msym" aria-hidden>
              close
            </span>
          </button>
        </header>

        <div className="sp-amounts" role="radiogroup" aria-label="Donation amount">
          {AMOUNTS.map((a) => (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={selectedId === a.id}
              className={"sp-amount" + (selectedId === a.id ? " is-selected" : "")}
              onClick={() => setSelectedId(a.id)}
            >
              <span className="sp-amount-n">
                ${a.amount}
                {a.recurring && <small>/mo</small>}
              </span>
              <span className="sp-amount-tier">{a.id}</span>
              {a.popular && <span className="sp-pop">popular</span>}
            </button>
          ))}
        </div>
        <p className="sp-note">
          Amount applies to GitHub Sponsors. Buy Me a Coffee opens its page to choose there.
        </p>

        <div className="sp-links">
          <a
            className="sp-btn is-primary"
            href={sponsorsUrl(selected.amount, selected.recurring)}
            target="_blank"
            rel="noopener"
            onClick={closeSponsor}
          >
            <span className="msym" aria-hidden>
              favorite
            </span>
            GitHub Sponsors
          </a>
          <a
            className="sp-btn"
            href={BUY_ME_A_COFFEE_URL}
            target="_blank"
            rel="noopener"
            onClick={closeSponsor}
          >
            <span className="msym" aria-hidden>
              local_cafe
            </span>
            Buy Me a Coffee
          </a>
          <button type="button" className="sp-later" onClick={closeSponsor}>
            Maybe later
          </button>
        </div>

        <footer className="dl-foot sp-foot">
          100% of donations fund development. No feature is ever paywalled.
        </footer>
      </div>
    </div>
  );
}
