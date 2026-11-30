import { AdminStatTile } from "@/features/admin/ui";

import {
  WAITING_EVENT_REQUESTS_HREF,
  WAITING_SESSIONS_HREF,
  WAITING_VISITS_HREF,
} from "@/features/admin/dashboard/types";

export interface DashboardStatsProps {
  orders: string;
  revenue: string;
  pendingRegistrations: string;
  pendingBookings: string;
  unreadMessages: string;
  newCommissions: string;
  waitingVisits: string;
}

export function DashboardStats({
  orders,
  revenue,
  pendingRegistrations,
  pendingBookings,
  unreadMessages,
  newCommissions,
  waitingVisits,
}: DashboardStatsProps) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
      <AdminStatTile label="Orders" value={orders} hint="Last 30 days" />
      <AdminStatTile label="Revenue" value={revenue} hint="Last 30 days" />
      <AdminStatTile
        label="Event requests"
        value={pendingRegistrations}
        hint="Waiting on you"
        href={WAITING_EVENT_REQUESTS_HREF}
      />
      <AdminStatTile
        label="Session requests"
        value={pendingBookings}
        hint="Waiting on you"
        href={WAITING_SESSIONS_HREF}
      />
      <AdminStatTile
        label="Messages"
        value={unreadMessages}
        hint="Unread in the inbox"
      />
      <AdminStatTile
        label="Briefs"
        value={newCommissions}
        hint="Nobody has read yet"
      />
      <AdminStatTile
        label="Visit requests"
        value={waitingVisits}
        hint="Waiting on you"
        href={WAITING_VISITS_HREF}
      />
    </div>
  );
}
