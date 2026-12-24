import { SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { persistClientSettingsPatch, useClientSettings } from "../../hooks/useSettings";

const LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: msg("Last user message"),
  created_at: msg("Created at"),
  manual: msg("Manual"),
};

/** The project order choice, shared by General settings and the full order editor. */
export function ProjectSortOrderSelect() {
  const gt = useGT();
  const m = useMessages();
  const sortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  return (
    <Select
      value={sortOrder}
      onValueChange={(value) => {
        if (value === "manual" || value === "created_at" || value === "updated_at")
          void persistClientSettingsPatch({ sidebarProjectSortOrder: value });
      }}
    >
      <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Project order`}>
        <SelectValue>{m(LABELS[sortOrder])}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {SidebarProjectSortOrder.literals.map((value) => (
          <SelectItem hideIndicator key={value} value={value}>
            {m(LABELS[value])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
