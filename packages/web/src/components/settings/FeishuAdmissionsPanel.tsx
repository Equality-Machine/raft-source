// This fork: the internal Raft's "Add members" (store/raftInternal.ts). New people sign in with
// Feishu; their first sign-in sends a request, which an owner or admin approves or rejects here,
// and an email can be let in ahead of time. Someone with an account who was removed from the
// Server (a request's, or an older Feishu account's listed in `removedMembers`) is added back
// with "Re-add". The server: routes/feishuAdmissions.ts.
import { useCallback, useEffect, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { useIntl } from "react-intl";
import { X } from "lucide-react";
import { Badge, Button, Input, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowMeta, ListRowTitle, helperText } from "@botiverse/raft-ui";
import { validateEmailAddress } from "@botiverse/raft-shared";
import api from "../../api/client";
import Banner from "../ui/Banner";
import FormField from "../ui/FormField";
import { DeploymentUserLimitText } from "../ui/DeploymentUserLimitText";
import { isDeploymentUserLimitRefusal } from "../../utils/deploymentUserLimit";

type AdmissionStatus = "pending" | "approved" | "rejected";

export interface FeishuAdmissionRequest {
  unionId: string;
  name: string | null;
  email: string | null;
  status: AdmissionStatus;
  lastRequestedAt: string;
  preallowedEmail: string | null;
  accountUserId: string | null;
  /** Whether the person with this account is in the Server now (absent from older servers). */
  inServer?: boolean;
  removedFromServer?: boolean;
}

/** A Feishu person removed from the Server who has no request (an account from before requests). */
export interface FeishuRemovedMember {
  unionId: string;
  userId: string;
  name: string | null;
  email: string | null;
  removedAt: string;
}

export interface FeishuPreallowedEmail {
  email: string;
  addedAt: string;
  usedAt: string | null;
}

type Failure = { kind: "message"; text: string } | { kind: "limit" } | null;
type Decision = "approve" | "reject" | "rejoin";

/** An account that is not in the Server now: "Re-add" brings it back. */
function canRejoin(request: FeishuAdmissionRequest): boolean {
  return !!request.accountUserId && request.inServer === false;
}

function AdmissionStatusBadge({ request }: { request: FeishuAdmissionRequest }) {
  const { formatMessage } = useIntl();
  if (request.accountUserId && request.removedFromServer) return <Badge appearance="soft" variant="muted">{formatMessage({ id: "fork.admission.status.removed" })}</Badge>;
  if (request.accountUserId && request.inServer === false) return <Badge appearance="soft" variant="muted">{formatMessage({ id: "fork.admission.status.notInServer" })}</Badge>;
  if (request.accountUserId) return <Badge appearance="soft" variant="success">{formatMessage({ id: "fork.admission.status.joined" })}</Badge>;
  if (request.status === "approved") return <Badge appearance="soft" variant="success">{formatMessage({ id: "fork.admission.status.approved" })}</Badge>;
  if (request.status === "rejected") return <Badge appearance="soft" variant="muted">{formatMessage({ id: "fork.admission.status.rejected" })}</Badge>;
  return <Badge appearance="soft" variant="warning">{formatMessage({ id: "fork.admission.status.pending" })}</Badge>;
}

/** One person who signed in with Feishu: who, when, where their request stands, and what an admin can do with it. */
function AdmissionRow({ request, busy, onDecide }: { request: FeishuAdmissionRequest; busy: boolean; onDecide: (unionId: string, decision: Decision) => void }) {
  const { formatDate, formatMessage } = useIntl();
  const approve = useCallback(() => onDecide(request.unionId, "approve"), [onDecide, request.unionId]);
  const reject = useCallback(() => onDecide(request.unionId, "reject"), [onDecide, request.unionId]);
  const rejoin = useCallback(() => onDecide(request.unionId, "rejoin"), [onDecide, request.unionId]);
  const detail = [
    request.email ?? formatMessage({ id: "fork.admission.noEmail" }),
    request.preallowedEmail
      ? formatMessage({ id: "fork.admission.viaPreallow" })
      : formatMessage({ id: "fork.admission.requestedAt" }, { time: formatDate(request.lastRequestedAt, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) }),
  ].join(" · ");
  return (
    <ListRow variant="plain" interactive={false} data-testid="feishu-admission-request">
      <ListRowBody>
        <ListRowTitle>{request.name || request.email || request.unionId}</ListRowTitle>
        <ListRowDescription wrap>{detail}</ListRowDescription>
      </ListRowBody>
      <ListRowMeta className="shrink-0"><AdmissionStatusBadge request={request} /></ListRowMeta>
      {canRejoin(request) ? (
        <Button variant="outline" size="sm" type="button" className="shrink-0" disabled={busy} onClick={rejoin}>
          {formatMessage({ id: "fork.admission.rejoin" })}
        </Button>
      ) : request.accountUserId ? null : (
        <div className="flex shrink-0 gap-2">
          {request.status === "pending" ? (
            <Button variant="outline" size="sm" type="button" disabled={busy} onClick={reject}>
              {formatMessage({ id: "fork.admission.reject" })}
            </Button>
          ) : null}
          {request.status === "approved" ? (
            <Button variant="outline" size="sm" type="button" disabled={busy} onClick={reject}>
              {formatMessage({ id: "fork.admission.revoke" })}
            </Button>
          ) : (
            <Button variant="accent" size="sm" type="button" disabled={busy} onClick={approve}>
              {formatMessage({ id: "fork.admission.approve" })}
            </Button>
          )}
        </div>
      )}
    </ListRow>
  );
}

/** A Feishu person removed from the Server without a request row: who, when, and "Re-add". */
function RemovedMemberRow({ member, busy, onDecide }: { member: FeishuRemovedMember; busy: boolean; onDecide: (unionId: string, decision: Decision) => void }) {
  const { formatDate, formatMessage } = useIntl();
  const rejoin = useCallback(() => onDecide(member.unionId, "rejoin"), [member.unionId, onDecide]);
  const detail = [
    member.email ?? formatMessage({ id: "fork.admission.noEmail" }),
    formatMessage({ id: "fork.admission.removedAt" }, { time: formatDate(member.removedAt, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) }),
  ].join(" · ");
  return (
    <ListRow variant="plain" interactive={false} data-testid="feishu-admission-removed-member">
      <ListRowBody>
        <ListRowTitle>{member.name || member.email || member.unionId}</ListRowTitle>
        <ListRowDescription wrap>{detail}</ListRowDescription>
      </ListRowBody>
      <ListRowMeta className="shrink-0">
        <Badge appearance="soft" variant="muted">{formatMessage({ id: "fork.admission.status.removed" })}</Badge>
      </ListRowMeta>
      <Button variant="outline" size="sm" type="button" className="shrink-0" disabled={busy} onClick={rejoin}>
        {formatMessage({ id: "fork.admission.rejoin" })}
      </Button>
    </ListRow>
  );
}

function PreallowedRow({ entry, busy, onRemove }: { entry: FeishuPreallowedEmail; busy: boolean; onRemove: (email: string) => void }) {
  const { formatMessage } = useIntl();
  const remove = useCallback(() => onRemove(entry.email), [entry.email, onRemove]);
  return (
    <ListRow variant="plain" interactive={false}>
      <ListRowBody>
        <ListRowTitle>{entry.email}</ListRowTitle>
      </ListRowBody>
      <ListRowMeta className="shrink-0">
        {formatMessage({ id: entry.usedAt ? "fork.admission.preallowUsed" : "fork.admission.preallowUnused" })}
      </ListRowMeta>
      <Button
        variant="outline" size="icon-md" type="button"
        className="shrink-0"
        disabled={busy}
        aria-label={formatMessage({ id: "fork.admission.preallowRemove" })}
        onClick={remove}
      >
        <X size={14} />
      </Button>
    </ListRow>
  );
}

export function FeishuAdmissionsPanel({ serverId }: { serverId: string }) {
  const { formatMessage } = useIntl();
  const [requests, setRequests] = useState<FeishuAdmissionRequest[] | null>(null);
  const [preallowed, setPreallowed] = useState<FeishuPreallowedEmail[]>([]);
  const [removedMembers, setRemovedMembers] = useState<FeishuRemovedMember[]>([]);
  const [failure, setFailure] = useState<Failure>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const base = `/servers/${serverId}/feishu-admissions`;

  const load = useCallback(async () => {
    try {
      const { data } = await api.get<{ requests: FeishuAdmissionRequest[]; preallowed: FeishuPreallowedEmail[]; removedMembers?: FeishuRemovedMember[] }>(base);
      setRequests(data.requests);
      setPreallowed(data.preallowed);
      setRemovedMembers(data.removedMembers ?? []);
    } catch {
      setFailure({ kind: "message", text: formatMessage({ id: "fork.admission.loadFailed" }) });
    }
  }, [base, formatMessage]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = useCallback(async (request: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(null);
    try {
      await request();
      await load();
    } catch (err) {
      setFailure(isDeploymentUserLimitRefusal(err)
        ? { kind: "limit" }
        : { kind: "message", text: formatMessage({ id: "fork.admission.actionFailed" }) });
    } finally {
      setBusy(false);
    }
  }, [formatMessage, load]);

  const decide = useCallback((unionId: string, decision: Decision) => {
    void act(() => api.post(`${base}/${encodeURIComponent(unionId)}/${decision}`));
  }, [act, base]);

  const removePreallowed = useCallback((value: string) => {
    void act(() => api.delete(`${base}/preallowed/${encodeURIComponent(value)}`));
  }, [act, base]);

  const handleEmailChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setEmail(event.target.value), []);
  const trimmed = email.trim();
  const emailProblem = trimmed ? validateEmailAddress(trimmed) : null;
  const handlePreallow = useCallback((event: FormEvent) => {
    event.preventDefault();
    if (!trimmed || validateEmailAddress(trimmed)) return;
    void act(async () => {
      await api.post(`${base}/preallowed`, { email: trimmed });
      setEmail("");
    });
  }, [act, base, trimmed]);

  return (
    <div className="stack-y-4" data-testid="feishu-admissions">
      {failure ? (
        <Banner intent="warning" density="sm">
          {failure.kind === "limit" ? <DeploymentUserLimitText /> : failure.text}
        </Banner>
      ) : null}

      <ListRowGroup data-testid="feishu-admission-requests">
        <ListRow variant="plain" interactive={false}>
          <ListRowBody>
            <ListRowDescription wrap>{formatMessage({ id: "fork.admission.description" })}</ListRowDescription>
          </ListRowBody>
        </ListRow>
        {requests === null ? null : requests.length === 0 && removedMembers.length === 0 ? (
          <ListRow variant="plain" interactive={false}>
            <ListRowBody>
              <ListRowDescription wrap>{formatMessage({ id: "fork.admission.empty" })}</ListRowDescription>
            </ListRowBody>
          </ListRow>
        ) : (
          <>
            {requests.map((request) => (
              <AdmissionRow key={request.unionId} request={request} busy={busy} onDecide={decide} />
            ))}
            {removedMembers.map((member) => (
              <RemovedMemberRow key={member.unionId} member={member} busy={busy} onDecide={decide} />
            ))}
          </>
        )}
      </ListRowGroup>

      <ListRowGroup data-testid="feishu-admission-preallow">
        <ListRow variant="plain" interactive={false}>
          <ListRowBody render={<div />}>
            <form className="stack-y-3" onSubmit={handlePreallow}>
              <FormField
                label={formatMessage({ id: "fork.admission.preallowLabel" })}
                size="compact"
                htmlFor="feishu-preallow-email"
                hint={helperText(formatMessage({ id: "fork.admission.preallowDescription" }), { why: "consequence", about: "feishu admission" })}
              >
                <Input
                  id="feishu-preallow-email"
                  type="email"
                  className="w-full"
                  placeholder={formatMessage({ id: "fork.admission.preallowEmail" })}
                  value={email}
                  onChange={handleEmailChange}
                  aria-invalid={emailProblem ? true : undefined}
                />
              </FormField>
              <Button variant="outline" size="md" type="submit" disabled={busy || !trimmed || !!emailProblem}>
                {formatMessage({ id: "fork.admission.preallowAdd" })}
              </Button>
            </form>
          </ListRowBody>
        </ListRow>
        {preallowed.map((entry) => (
          <PreallowedRow key={entry.email} entry={entry} busy={busy} onRemove={removePreallowed} />
        ))}
      </ListRowGroup>
    </div>
  );
}
