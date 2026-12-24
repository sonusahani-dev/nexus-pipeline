/** Status and severity badges. Values come from closed sets but are still rendered as text nodes only. */
export function SeverityBadge({ severity }: { severity: string }) {
  return <span className={`pill sev sev-${severity}`}>{severity}</span>;
}
export function StatusBadge({ status }: { status: string }) {
  return <span className={`pill status status-${status}`}>{status}</span>;
}
export function IncidentTags({ reopened, suppressed }: { reopened: number; suppressed: boolean }) {
  return (
    <>
      {reopened > 0 && <span className="pill">reopened x{reopened}</span>}
      {suppressed && <span className="pill">suppressed</span>}
    </>
  );
}
