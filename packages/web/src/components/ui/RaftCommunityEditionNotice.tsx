// This fork: the notice the Raft License (Part I §6) asks every deployment of the source-available
// edition to show, which upstream's web lacks. Shown on the internal Raft (store/raftInternal.ts) at the
// foot of the sign-in page and in Settings → About. The words are the License's, the same in every locale.
import { TextSans } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";

export function RaftCommunityEditionNotice({ className }: { className?: string }) {
  const { formatMessage } = useIntl();
  return (
    <TextSans size="caption" className={className} data-testid="raft-community-edition-notice">
      {formatMessage({ id: "fork.attribution.poweredBy" })}
    </TextSans>
  );
}
