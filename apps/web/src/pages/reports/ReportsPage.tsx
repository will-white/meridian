import { Card, Empty } from "../../components/ui.js";

/** The Reports page (docs/design/phase-6/polish.md §1.10); its five reports arrive with the report pages. */
export function ReportsPage() {
  return (
    <>
      <h1>Reports</h1>
      <Card>
        <Empty>No reports are available yet.</Empty>
      </Card>
    </>
  );
}
