import ArchivedChannelsSection from "../../../components/settings/ArchivedChannelsSection";
import OrphanedJointChannelsSection from "../../../components/settings/OrphanedJointChannelsSection";
import ArchivedAgentsSection from "../../../components/settings/ArchivedAgentsSection";
import { ProfileSection } from "./ProfileSection";
import { PublicVisibilitySection } from "./PublicVisibilitySection";
import { DangerZoneSection } from "./DangerZoneSection";
import { useRaftInternal } from "../../../store/raftInternal";

export function ServerTabContent() {
  // This fork: the internal Raft has no channels shared with other Servers, so nothing to clean up.
  const raftInternal = useRaftInternal();
  return (
    <>
      <ProfileSection />
      <PublicVisibilitySection />
      <ArchivedChannelsSection />
      {raftInternal ? null : <OrphanedJointChannelsSection />}
      <ArchivedAgentsSection />
      <DangerZoneSection />
    </>
  );
}
