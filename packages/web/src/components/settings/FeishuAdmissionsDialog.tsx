// This fork: the server menu's "Add members" on the internal Raft (components/ui/useServerSwitcher.tsx),
// in place of upstream's invite dialog.
import { useIntl } from "react-intl";
import { useServerStore } from "../../store/serverStore";
import DialogCard from "../ui/DialogCard";
import { FeishuAdmissionsPanel } from "./FeishuAdmissionsPanel";

export function FeishuAdmissionsDialog({ onClose }: { onClose: () => void }) {
  const { formatMessage } = useIntl();
  const serverId = useServerStore((s) => s.current?.id);
  return (
    <DialogCard title={formatMessage({ id: "fork.admission.dialogTitle" })} onClose={onClose} maxWidthClass="max-w-lg" narrow="sheet" testId="feishu-admissions-dialog">
      {serverId ? <FeishuAdmissionsPanel serverId={serverId} /> : null}
    </DialogCard>
  );
}
