// The risky-statement gate every free-form runner shares (SQL editor, SQL
// terminal, CQL tab, Cassandra shell).
//
//   const risk = useRiskGuard();
//   risk.guard(statements, "sql", () => actuallyRun());
//   …
//   {risk.modal}
//
// An optional fourth argument is told when the user backs out, for a surface
// that has to say so itself (the terminal prints "Cancelled.").
//
// `guard` calls `proceed` straight away when nothing in `statements` is risky,
// when the user turned "Confirm risky statements" off, or when the workspace
// is read-only (the backend refuses the write, so a confirm in front of that
// refusal would only be noise). Otherwise it parks the run behind
// `RiskyRunModal` and `proceed` fires on "Run anyway".

import { useCallback, useState, type ReactNode } from "react";

import { useReadOnly } from "../../../shared/ui/readOnlyContext";
import { useSettingsStore } from "../../settings/state";
import { RiskyRunModal } from "../components/RiskyRunModal";
import { risksIn, type RiskDialect, type RiskyStatement } from "../riskyStatement";

interface Pending {
  risks: RiskyStatement[];
  total: number;
  proceed: () => void;
  cancelled?: () => void;
}

export interface RiskGuard {
  /** Run `proceed` now, or after the user confirms the risky statements. */
  guard: (
    statements: string[],
    dialect: RiskDialect,
    proceed: () => void,
    cancelled?: () => void,
  ) => void;
  /** Render this somewhere in the component; `null` while nothing is pending. */
  modal: ReactNode;
}

export function useRiskGuard(): RiskGuard {
  const enabled = useSettingsStore((s) => s.settings.confirmRisky);
  const readOnly = useReadOnly();
  const [pending, setPending] = useState<Pending | null>(null);

  const guard = useCallback(
    (statements: string[], dialect: RiskDialect, proceed: () => void, cancelled?: () => void) => {
      const risks = enabled && !readOnly ? risksIn(statements, dialect) : [];
      if (risks.length === 0) {
        proceed();
        return;
      }
      setPending({ risks, total: statements.length, proceed, cancelled });
    },
    [enabled, readOnly],
  );

  const modal = pending ? (
    <RiskyRunModal
      risks={pending.risks}
      total={pending.total}
      onCancel={() => {
        const { cancelled } = pending;
        setPending(null);
        cancelled?.();
      }}
      onConfirm={() => {
        const { proceed } = pending;
        setPending(null);
        proceed();
      }}
    />
  ) : null;

  return { guard, modal };
}
