// This fork: Settings → Administration's read-only "Audit log" on the internal Raft
// (AdministrationTabContent.tsx), for the owners and admins who may read it. It reads upstream's
// GET /api/servers/:id/audit-events (server routes/servers.ts, services/integrationAuditService.ts):
// newest first, a page at a time ("Load more" follows `nextCursor`), filtered by the categories
// that route offers. The fork's own Feishu admission answers are there too (`feishu_admission.*`).
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ScrollText } from "lucide-react";
import { useIntl } from "react-intl";
import {
  Badge,
  Button,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowMeta,
  ListRowTitle,
  Select,
  SelectContent,
  SelectIcon,
  SelectList,
  SelectTrigger,
  SelectValue,
} from "@botiverse/raft-ui";
import api from "../../../api/client";
import Banner from "../../../components/ui/Banner";
import SectionHeader from "../../../components/ui/SectionHeader";
import { useServerPermissions } from "../../../hooks/useServerPermissions";
import type { MessageId } from "../../../i18n/messages/en";
import { useServerStore } from "../../../store/serverStore";
import { renderSelectItems } from "../shared/renderSelectItems";
import type { SelectOption } from "../shared/selectOptions";
import { AUDIT_LOG_PAGE_SIZE, auditEventTargetSummary, auditPersonName } from "./auditLogEvents";
import type { AuditEventsPage, ServerAuditEvent, ServerAuditPerson } from "./auditLogEvents";

/** The categories the route filters by (services/integrationAuditService.ts SERVER_AUDIT_EVENT_CATEGORIES). */
const FILTERS = ["all", "membership", "server_profile", "agent_credential", "computer", "sso"] as const;
type AuditFilter = typeof FILTERS[number];

const FILTER_LABEL: Record<AuditFilter, MessageId> = {
  all: "fork.auditLog.filter.all",
  membership: "fork.auditLog.filter.membership",
  server_profile: "fork.auditLog.filter.server_profile",
  agent_credential: "fork.auditLog.filter.agent_credential",
  computer: "fork.auditLog.filter.computer",
  sso: "fork.auditLog.filter.sso",
};

/** Words for the event types an admin meets most; any other shows its type as recorded. */
const EVENT_LABEL: Partial<Record<string, MessageId>> = {
  "feishu_admission.approved": "fork.auditLog.event.feishuAdmissionApproved",
  "feishu_admission.rejected": "fork.auditLog.event.feishuAdmissionRejected",
  "feishu_admission.rejoined": "fork.auditLog.event.feishuAdmissionRejoined",
  "feishu_admission.preallowed_added": "fork.auditLog.event.feishuAdmissionPreallowedAdded",
  "feishu_admission.preallowed_removed": "fork.auditLog.event.feishuAdmissionPreallowedRemoved",
  "membership.removed": "fork.auditLog.event.membershipRemoved",
  "membership.role_changed": "fork.auditLog.event.membershipRoleChanged",
  "membership.agent_role_changed": "fork.auditLog.event.membershipAgentRoleChanged",
  "server.profile_updated": "fork.auditLog.event.serverProfileUpdated",
  "agent_credential.issued": "fork.auditLog.event.agentCredentialIssued",
  "agent_credential.revoked": "fork.auditLog.event.agentCredentialRevoked",
  "computer.removed": "fork.auditLog.event.computerRemoved",
};

function AuditEventRow({ event, people }: { event: ServerAuditEvent; people: Record<string, ServerAuditPerson> }) {
  const { formatDate, formatMessage, locale } = useIntl();
  const labelId = EVENT_LABEL[event.eventType];
  const actor = event.actorType === "system"
    ? formatMessage({ id: "fork.auditLog.actor.system" })
    : auditPersonName(people, event.actorType, event.actorId) ?? formatMessage({ id: "fork.auditLog.actor.unknown" });
  const target = auditEventTargetSummary(event, people, locale);
  const when = formatDate(event.createdAt, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <ListRow variant="plain" interactive={false} data-testid="audit-log-event" data-event-type={event.eventType}>
      <ListRowBody>
        <ListRowTitle>{labelId ? formatMessage({ id: labelId }) : event.eventType}</ListRowTitle>
        <ListRowDescription wrap>{[actor, target, when].filter(Boolean).join(" · ")}</ListRowDescription>
      </ListRowBody>
      {event.outcome === "failure" ? (
        <ListRowMeta className="shrink-0">
          <Badge appearance="soft" variant="muted">{formatMessage({ id: "fork.auditLog.failed" })}</Badge>
        </ListRowMeta>
      ) : null}
    </ListRow>
  );
}

export function AuditLogPanel({ serverId }: { serverId: string }) {
  const { formatMessage } = useIntl();
  const filterLabelId = useId();
  const [filter, setFilter] = useState<AuditFilter>("all");
  const [events, setEvents] = useState<ServerAuditEvent[] | null>(null);
  const [people, setPeople] = useState<Record<string, ServerAuditPerson>>({});
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  // Only the latest request's answer is shown (a filter changed while a page was on its way).
  const requestSeq = useRef(0);

  const load = useCallback(async (cursor: string | null) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setFailed(false);
    try {
      const { data } = await api.get<AuditEventsPage>(`/servers/${serverId}/audit-events`, {
        params: {
          limit: AUDIT_LOG_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
          ...(filter === "all" ? {} : { category: filter }),
        },
      });
      if (seq !== requestSeq.current) return;
      setEvents((previous) => cursor && previous ? [...previous, ...data.events] : data.events);
      setPeople((previous) => cursor ? { ...previous, ...data.people } : data.people);
      setNextCursor(data.nextCursor);
    } catch {
      if (seq !== requestSeq.current) return;
      setFailed(true);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [filter, serverId]);

  // The first page, again whenever the filter changes (its handler clears the list first).
  useEffect(() => {
    void load(null);
  }, [load]);

  const loadMore = useCallback(() => {
    if (nextCursor) void load(nextCursor);
  }, [load, nextCursor]);

  const filterOptions = useMemo<SelectOption[]>(() => FILTERS.map((value) => ({
    value,
    label: formatMessage({ id: FILTER_LABEL[value] }),
  })), [formatMessage]);
  const handleFilterChange = useCallback((value: unknown) => {
    if (typeof value !== "string" || !(FILTERS as readonly string[]).includes(value)) return;
    setFilter(value as AuditFilter);
    setEvents(null);
    setNextCursor(null);
  }, []);

  return (
    <div className="stack-y-4" data-testid="audit-log">
      {failed ? (
        <Banner intent="warning" density="sm">{formatMessage({ id: "fork.auditLog.loadFailed" })}</Banner>
      ) : null}
      <ListRowGroup data-testid="audit-log-events">
        <ListRow variant="plain" interactive={false}>
          <ListRowBody>
            <ListRowTitle id={filterLabelId}>{formatMessage({ id: "fork.auditLog.filterLabel" })}</ListRowTitle>
            <ListRowDescription wrap>{formatMessage({ id: "fork.auditLog.description" })}</ListRowDescription>
          </ListRowBody>
          <Select items={filterOptions} value={filter} onValueChange={handleFilterChange}>
            <SelectTrigger fit className="@max-lg:w-full @max-lg:max-w-sm" aria-labelledby={filterLabelId} data-testid="audit-log-filter">
              <SelectValue />
              <SelectIcon />
            </SelectTrigger>
            <SelectContent>
              <SelectList>
                {renderSelectItems(filterOptions)}
              </SelectList>
            </SelectContent>
          </Select>
        </ListRow>
        {events === null ? null : events.length === 0 ? (
          <ListRow variant="plain" interactive={false}>
            <ListRowBody>
              <ListRowDescription wrap>{formatMessage({ id: "fork.auditLog.empty" })}</ListRowDescription>
            </ListRowBody>
          </ListRow>
        ) : events.map((event) => <AuditEventRow key={event.id} event={event} people={people} />)}
      </ListRowGroup>
      {nextCursor ? (
        <Button variant="outline" size="md" type="button" disabled={loading} onClick={loadMore} data-testid="audit-log-load-more">
          {formatMessage({ id: "fork.auditLog.loadMore" })}
        </Button>
      ) : null}
    </div>
  );
}

export function AuditLogSection() {
  const { formatMessage } = useIntl();
  const serverId = useServerStore((s) => s.current?.id);
  const { capabilities } = useServerPermissions();
  // The route's own rule: owners and admins (viewServerSettings).
  if (!serverId || !capabilities.viewServerSettings) return null;
  return (
    <div className="mb-6" id="audit-log">
      <SectionHeader className="mb-3" icon={<ScrollText size={16} />} label={formatMessage({ id: "fork.auditLog.sectionLabel" })} />
      {/* A new Server is a new list (key), not the last one's rows with this one's next page. */}
      <AuditLogPanel key={serverId} serverId={serverId} />
    </div>
  );
}
