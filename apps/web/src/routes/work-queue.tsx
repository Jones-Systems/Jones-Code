import { createFileRoute } from "@tanstack/react-router";
import { WorkQueuePage, validatePromptSearch } from "../components/workQueue/WorkQueuePage";
import { WorkQueuePreview } from "../components/workQueue/WorkQueuePreview";
import { isStandaloneQueuePreview } from "../jones/workQueue/standaloneQueuePreview";

export const Route = createFileRoute("/work-queue")({
  component: PromptsRoute,
  validateSearch: validatePromptSearch,
});

function PromptsRoute() {
  // A hosted document opened on /work-queue shows the sample queue, without the app shell.
  if (isStandaloneQueuePreview(Route.fullPath)) return <WorkQueuePreview />;
  return <LivePromptsRoute />;
}

function LivePromptsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <WorkQueuePage
      navigation={{
        search,
        replace: (patch) => {
          void navigate({
            search: (previous) => ({ ...previous, ...patch }),
            replace: true,
            ignoreBlocker: true,
          });
        },
      }}
    />
  );
}
