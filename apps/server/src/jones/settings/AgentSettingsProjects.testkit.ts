import { EventId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";

export const layerProjects = (ids: ReadonlyArray<ProjectId>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const projects = yield* Projects.ProjectStoreV2;
      for (const [index, projectId] of ids.entries()) {
        const at = "2026-01-01T00:00:00.000Z";
        yield* projects.apply({
          type: "project.created",
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          sequence: index + 1,
          eventId: EventId.make(`project-fixture-${index}`),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: projectId,
            workspaceRoot: `/synthetic/settings-project-${index}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
      }
    }),
  ).pipe(Layer.provideMerge(Projects.layer), Layer.provide(Sqlite.layerMemory));
