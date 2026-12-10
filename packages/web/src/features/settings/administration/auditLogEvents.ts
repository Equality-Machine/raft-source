// This fork: the internal Raft's Audit log (AuditLogSection.tsx): the shape of upstream's
// GET /api/servers/:id/audit-events page and the words that say what an event was done to.
/** One row of the route's `events` (the fields this page reads). */
export interface ServerAuditEvent {
  id: string;
  eventType: string;
  eventCategory: string;
  outcome: "success" | "failure";
  actorType: "human" | "agent" | "system";
  actorId: string | null;
  subjectType: string | null;
  subjectId: string | null;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  /** Only a platform admin's plan change carries one (projectServerPlanChangedForServerAudit). */
  summary?: { zh: string; en: string };
}

export interface ServerAuditPerson {
  type: "human" | "agent";
  id: string;
  name: string;
  displayName: string | null;
}

export interface AuditEventsPage {
  events: ServerAuditEvent[];
  nextCursor: string | null;
  people: Record<string, ServerAuditPerson>;
}

/** Events per request ("Load more" asks for the next as many). */
export const AUDIT_LOG_PAGE_SIZE = 50;

export function auditPersonName(people: Record<string, ServerAuditPerson>, type: string | null, id: string | null): string | null {
  if (!type || !id) return null;
  const person = people[`${type}:${id}`];
  return person ? person.displayName?.trim() || person.name : null;
}

function metadataText(metadata: Record<string, unknown> | null, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * What the event was done to, in a few words: the person or agent it names, the Feishu person
 * or email of an admission, a role change. Null when it names nothing more.
 */
export function auditEventTargetSummary(event: ServerAuditEvent, people: Record<string, ServerAuditPerson>, locale: string): string | null {
  if (event.summary) return locale.startsWith("zh") ? event.summary.zh : event.summary.en;
  const metadata = event.metadata ?? {};
  const parts: string[] = [];
  const who = auditPersonName(people, event.targetType, event.targetId)
    ?? auditPersonName(people, event.subjectType, event.subjectId)
    ?? auditPersonName(people, "agent", metadataText(metadata, "agentId"))
    ?? metadataText(metadata, "name");
  if (who) parts.push(who);
  const email = metadataText(metadata, "email");
  if (email && email !== who) parts.push(email);
  const previousRole = metadataText(metadata, "previousRole");
  const nextRole = metadataText(metadata, "nextRole");
  if (previousRole && nextRole) parts.push(`${previousRole} → ${nextRole}`);
  if (parts.length === 0) {
    const unionId = metadataText(metadata, "unionId");
    if (unionId) parts.push(unionId);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
