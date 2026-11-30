import { Button } from "@/components/ui/button";

import { formatDateTime, formatTime } from "@/lib/format";

import {
  ADMIN_TD,
  ADMIN_TH,
  ADMIN_TR,
  AdminEmptyRow,
  AdminStatusPill,
  AdminTableFrame,
} from "@/features/admin/ui";

import {
  describeWindow,
  type VisitTableRow,
} from "@/features/admin/visits/types";

const COLUMN_COUNT = 5;

export interface VisitsTableProps {
  rows: VisitTableRow[];
  isBusy: boolean;
  busyId: string | null;
  emptyMessage: string;
  onApprove: (id: string) => void;
  onCancel: (id: string) => void;
}

export function VisitsTable({
  rows,
  isBusy,
  busyId,
  emptyMessage,
  onApprove,
  onCancel,
}: VisitsTableProps) {
  return (
    <AdminTableFrame caption="Everyone coming by the studio" isBusy={isBusy}>
      <thead>
        <tr>
          <th className={ADMIN_TH}>When</th>
          <th className={ADMIN_TH}>Who</th>
          <th className={ADMIN_TH}>They said</th>
          <th className={ADMIN_TH}>Status</th>
          <th className={ADMIN_TH}>Actions</th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 && (
          <AdminEmptyRow colSpan={COLUMN_COUNT} message={emptyMessage} />
        )}
        {rows.map((row) => (
          <tr key={row.id} className={ADMIN_TR}>
            <td className={`${ADMIN_TD} tnum`}>
              {describeWindow(
                formatDateTime(row.startsAt),
                formatTime(row.endsAt),
              )}
            </td>
            <td className={ADMIN_TD}>
              {row.name}
              <span className="block text-[12px] text-muted-foreground tnum">
                {row.phone}
              </span>
              <span className="block text-[12px] wrap-anywhere text-muted-foreground">
                {row.customerEmail}
              </span>
            </td>
            <td className={`${ADMIN_TD} max-w-72 text-muted-foreground`}>
              {row.note === null ? "—" : row.note}
            </td>
            <td className={ADMIN_TD}>
              <AdminStatusPill label={row.statusLabel} tone={row.statusTone} />
            </td>
            <td className={ADMIN_TD}>
              <div className="flex gap-2 whitespace-nowrap">
                {row.canApprove && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busyId === row.id}
                    onClick={() => onApprove(row.id)}
                  >
                    Approve
                  </Button>
                )}
                {row.canCancel && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busyId === row.id}
                    onClick={() => onCancel(row.id)}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </AdminTableFrame>
  );
}
