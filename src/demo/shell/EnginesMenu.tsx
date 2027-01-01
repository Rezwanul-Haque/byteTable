// "16 engines" in the menu bar: every engine ByteTable opens, read from the
// app's own list so the number cannot fall behind. One with a sample database
// opens it in the demo; the rest need a server, so they lead to the download.

import { EngineMark } from "../../shared/ui/EngineMark";
import { ENGINE_META } from "../../shared/ui/engineMeta";
import type { BadgeEngine } from "../../shared/types";
import type { CONN_ID } from "../backend/types";
import { openDownload } from "../downloadDialog";
import { openSample, openSampleCsv } from "../features/recipes";
import { stopTour } from "../tour";
import "./EnginesMenu.css";

const ALL = Object.keys(ENGINE_META) as BadgeEngine[];

type SampleKey = keyof typeof CONN_ID;

/** The engine behind each of the demo's databases. Typed by the demo's own list,
 *  so a database added there does not compile until it is offered here. */
const ENGINE_OF: Record<SampleKey, BadgeEngine> = {
  sqlite: "sqlite",
  mysql: "mysql",
  redis: "redis",
  mongo: "mongodb",
  consul: "consul",
  minio: "minio",
  s3: "s3",
  r2: "r2",
  elasticsearch: "elasticsearch",
};

const SAMPLES = Object.fromEntries(
  (Object.keys(ENGINE_OF) as SampleKey[]).map((key) => [ENGINE_OF[key], key]),
) as Partial<Record<BadgeEngine, SampleKey>>;

const inDemo = (e: BadgeEngine) => e === "csv" || e in SAMPLES;
// What can be tried here comes first.
const ORDER = [...ALL.filter(inDemo), ...ALL.filter((e) => !inDemo(e))];

const nameOf = (e: BadgeEngine) => (e === "csv" ? "CSV files" : ENGINE_META[e].label);

function pick(e: BadgeEngine): void {
  stopTour();
  const sample = SAMPLES[e];
  if (sample) void openSample(sample).catch(() => undefined);
  else if (e === "csv") void openSampleCsv().catch(() => undefined);
  else openDownload();
}

export function EnginesMenu({
  open: isOpen,
  onToggle,
  onHover,
  onClose,
}: {
  open: boolean;
  onToggle: () => void;
  onHover: () => void;
  onClose: () => void;
}) {
  return (
    <div className="demo-menu demo-engines">
      <button
        type="button"
        className={"demo-menu-title demo-engines-btn" + (isOpen ? " is-open" : "")}
        aria-expanded={isOpen}
        aria-haspopup="menu"
        onClick={onToggle}
        onPointerEnter={onHover}
      >
        <span className="msym" aria-hidden>
          database
        </span>
        {ALL.length} engines
      </button>
      {isOpen && (
        <div className="demo-menu-list demo-engines-pop">
          <ul role="menu" aria-label="Engines">
            {ORDER.map((e) => (
              <li key={e} role="none">
                <button
                  type="button"
                  role="menuitem"
                  title={inDemo(e) ? "Open a sample in the demo" : "In the desktop app"}
                  onClick={() => {
                    onClose();
                    pick(e);
                  }}
                >
                  <EngineMark engine={e} size={18} />
                  <span>{nameOf(e)}</span>
                  {inDemo(e) && <i>Try it</i>}
                </button>
              </li>
            ))}
          </ul>
          <p>“Try it” opens a sample here. The others need the desktop app.</p>
        </div>
      )}
    </div>
  );
}
