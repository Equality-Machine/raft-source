import { useServerPermissions } from "../../../hooks/useServerPermissions";
import { AdminsSection } from "./AdminsSection";
import { SystemChannelsSection } from "./SystemChannelsSection";
import { InvitesSection } from "./InvitesSection";
import { JoinLinksSection } from "./JoinLinksSection";
import { PreJoinAgreementSection } from "./PreJoinAgreementSection";
import { OnboardingAgentSection } from "./OnboardingAgentSection";
import { ServerTranslationSection } from "./ServerTranslationSection";
import { MemberPermissionsSection } from "./MemberPermissionsSection";
import { ContextViewGrantsSection } from "./ContextViewGrantsSection";
import { ServerSsoSection } from "../sso/ServerSsoSection";
import { WorkspaceProductAnalyticsSection } from "../../../components/settings/UsageDataSettings";
import { ServerDataPrivacySection } from "./ServerDataPrivacySection";
import { FeishuAdmissionsSection } from "./FeishuAdmissionsSection";
import { AuditLogSection } from "./AuditLogSection";
import { useRaftInternal } from "../../../store/raftInternal";

export function AdministrationTabContent() {
  const { capabilities } = useServerPermissions();
  const raftInternal = useRaftInternal();
  return (
    <>
      {capabilities.changeMemberRoles && <AdminsSection />}
      {capabilities.changeChannelVisibility && <SystemChannelsSection />}
      {/* This fork: on the internal Raft people join by an admin's approval of their Feishu sign-in, not by invites or links. */}
      {raftInternal ? <FeishuAdmissionsSection /> : (
        <>
          <InvitesSection />
          <JoinLinksSection />
        </>
      )}
      {capabilities.editServerSettings && <PreJoinAgreementSection />}
      {capabilities.editServerSettings && <ServerSsoSection />}
      <OnboardingAgentSection />
      <ServerTranslationSection />
      {/* Product analytics and, for owners, the server's data export: one Data & privacy section. */}
      {capabilities.exportServerData
        ? <ServerDataPrivacySection />
        : capabilities.editServerSettings && <WorkspaceProductAnalyticsSection />}
      <MemberPermissionsSection />
      <ContextViewGrantsSection />
      {/* This fork: the internal Raft's read-only audit log, for owners and admins (AuditLogSection.tsx). */}
      {raftInternal && <AuditLogSection />}
    </>
  );
}
