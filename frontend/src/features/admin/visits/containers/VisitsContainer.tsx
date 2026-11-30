"use client";

import { useCallback, useMemo, useOptimistic, useState } from "react";

import { useMutation, useQuery } from "@apollo/client/react";
import {
  AdminStudioVisitsDocument,
  ApproveStudioVisitDocument,
  CancelStudioVisitDocument,
} from "@/graphql/generated/graphql";

import { useOptimisticAction } from "@/lib/use-optimistic-action";
import { type ReasonInput, useReasonAction } from "@/lib/use-reason-action";
import { describeError } from "@/lib/apollo/errors";

import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

import { useAdminQueryState, useSearchDraft } from "@/features/admin/shell";
import {
  AdminDateFilter,
  AdminLoadError,
  AdminPageHeader,
  AdminPagination,
  AdminReasonDialog,
  AdminSearchField,
  AdminToolbar,
  retryQuery,
} from "@/features/admin/ui";

import { VisitsTable } from "@/features/admin/visits/components/VisitsTable";
import {
  applyVisitPatch,
  toVisitRow,
  toVisitTableRow,
  toVisitsFilter,
  type VisitRow,
} from "@/features/admin/visits/types";

export function VisitsContainer() {
  const { values, page, isPending, patch } = useAdminQueryState();
  const search = values.search ?? "";
  const isCancelledShown = values.cancelled === "1";
  const isAwaitingOnly = values.awaiting === "1";

  const filter = useMemo(() => toVisitsFilter(values, page), [values, page]);

  const commitSearch = useCallback(
    (value: string) => patch({ search: value === "" ? null : value }),
    [patch],
  );
  const [searchDraft, setSearchDraft] = useSearchDraft(search, commitSearch);

  const { data, previousData, loading, error, refetch } = useQuery(
    AdminStudioVisitsDocument,
    {
      variables: { filter },
      fetchPolicy: "cache-and-network",
    },
  );

  const [cancelVisit] = useMutation(CancelStudioVisitDocument);
  const [approveVisit] = useMutation(ApproveStudioVisitDocument);
  // Read once per visit to the page; a window that closes while it is open waits for a reload.
  const [now] = useState(() => new Date());

  const result = data?.adminStudioVisits ?? previousData?.adminStudioVisits;

  const rows = useMemo<VisitRow[]>(
    () => (result?.items ?? []).map(toVisitRow),
    [result],
  );

  const [optimisticRows, patchRows] = useOptimistic(rows, applyVisitPatch);
  const tableRows = useMemo(
    () => optimisticRows.map((row) => toVisitTableRow(row, now)),
    [optimisticRows, now],
  );

  const cancel = useReasonAction({
    patch: ({ target }: ReasonInput<string>) =>
      patchRows({ kind: "cancel", id: target, at: new Date().toISOString() }),
    run: ({ target, reason }) =>
      cancelVisit({ variables: { id: target, reason } }),
    refresh: refetch,
    policy: () => "optional",
    requiredMessage: "Say why the visit is off",
    messages: {
      success: "Visit cancelled and the visitor is told",
      failure: "The visit could not be cancelled",
    },
  });

  // Approving is what takes the window; a clash with an approved visit comes back as an error toast.
  const approve = useOptimisticAction({
    patch: (id: string) =>
      patchRows({ kind: "approve", id, at: new Date().toISOString() }),
    run: (id: string) => approveVisit({ variables: { id } }),
    refresh: refetch,
    messages: {
      success: "Visit approved and the visitor is told",
      failure: "The visit could not be approved",
    },
  });

  const pageInfo = result?.page_info;
  const hasFilters =
    search !== "" ||
    values.from !== undefined ||
    values.to !== undefined ||
    isAwaitingOnly;

  if (!result && loading) {
    return (
      <div aria-busy="true" className="flex flex-col gap-3">
        <div className="h-20 animate-pulse bg-ash" />
        <div className="h-64 animate-pulse bg-ash" />
      </div>
    );
  }

  // Only a successful answer earns the empty message.
  const loadError =
    error && !data
      ? describeError(error, "The studio visits could not be loaded.")
      : null;

  return (
    <div className="flex flex-col gap-6">
      <AdminPageHeader
        eyebrow="Studio"
        title="Visits"
        description="Half-hour visit requests. A window is held only once you approve it."
        actions={null}
      />

      <AdminToolbar>
        <AdminSearchField
          id="visits-search"
          label="Search"
          placeholder="Name or phone"
          value={searchDraft}
          onChange={setSearchDraft}
        />
        <AdminDateFilter
          id="visits-from"
          label="From"
          value={values.from ?? ""}
          onChange={(value) => patch({ from: value === "" ? null : value })}
        />
        <AdminDateFilter
          id="visits-to"
          label="To"
          value={values.to ?? ""}
          onChange={(value) => patch({ to: value === "" ? null : value })}
        />
        <Label
          htmlFor="visits-cancelled"
          className="flex h-9 items-center gap-2 text-[13px]"
        >
          <Checkbox
            id="visits-cancelled"
            checked={isCancelledShown}
            onCheckedChange={(checked) =>
              patch({ cancelled: checked === true ? "1" : null })
            }
          />
          Show cancelled
        </Label>
        <Label
          htmlFor="visits-awaiting"
          className="flex h-9 items-center gap-2 text-[13px]"
        >
          <Checkbox
            id="visits-awaiting"
            checked={isAwaitingOnly}
            onCheckedChange={(checked) =>
              patch({ awaiting: checked === true ? "1" : null })
            }
          />
          Waiting on you
        </Label>
      </AdminToolbar>

      {loadError ? (
        <AdminLoadError
          message={loadError}
          isRetrying={loading}
          onRetry={retryQuery(refetch)}
        />
      ) : (
        <VisitsTable
          rows={tableRows}
          isBusy={isPending || (loading && result !== undefined)}
          busyId={cancel.pending ?? approve.pending}
          emptyMessage={
            hasFilters
              ? "No visits match that search"
              : "Nobody is coming by yet"
          }
          onApprove={approve.execute}
          onCancel={cancel.start}
        />
      )}

      {pageInfo && !loadError && (
        <AdminPagination
          page={pageInfo.page}
          limit={pageInfo.limit}
          total={pageInfo.total}
          hasMore={pageInfo.has_more}
          onPageChange={(next) => patch({ page: String(next) })}
        />
      )}

      <AdminReasonDialog
        isOpen={cancel.target !== null}
        title="Cancel this visit?"
        description="The request is closed, any held window goes back on offer, and the visitor is told."
        fieldLabel="Reason"
        hint="Optional. It goes into the email."
        placeholder="The kiln is running that morning"
        value={cancel.reason}
        error={cancel.error}
        confirmLabel="Cancel visit"
        isDestructive
        isRequired={false}
        isBusy={cancel.isPending}
        onValueChange={cancel.setReason}
        onConfirm={cancel.confirm}
        onOpenChange={(isOpen) => {
          if (!isOpen) cancel.close();
        }}
      />
    </div>
  );
}
