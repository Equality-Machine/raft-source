// This fork: Settings → Administration's "Requests to join" on the internal Raft, in place of
// upstream's Invites and Join links (AdministrationTabContent.tsx).
import { UserPlus } from "lucide-react";
import { useIntl } from "react-intl";
import { useServerStore } from "../../../store/serverStore";
import { useServerPermissions } from "../../../hooks/useServerPermissions";
import SectionHeader from "../../../components/ui/SectionHeader";
import { FeishuAdmissionsPanel } from "../../../components/settings/FeishuAdmissionsPanel";

export function FeishuAdmissionsSection() {
  const { formatMessage } = useIntl();
  const serverId = useServerStore((s) => s.current?.id);
  const { capabilities } = useServerPermissions();
  if (!serverId || !capabilities.inviteMembers) return null;
  return (
    <div className="mb-6" id="feishu-admissions">
      <SectionHeader className="mb-3" icon={<UserPlus size={16} />} label={formatMessage({ id: "fork.admission.sectionLabel" })} />
      <FeishuAdmissionsPanel serverId={serverId} />
    </div>
  );
}
