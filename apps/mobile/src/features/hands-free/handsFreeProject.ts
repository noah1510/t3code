import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import {
  findHandsFreeProject,
  HANDS_FREE_AGENTS_MD_V2,
  HANDS_FREE_PROJECT_NAME,
} from "./handsFreeProjectModel";
import { normalizeHandsFreePreferences } from "./handsFreeSettings";

export {
  filterThreadsForHandsFreeVisibility,
  findHandsFreeProject,
  HANDS_FREE_AGENTS_MD_V2,
  HANDS_FREE_PROJECT_NAME,
  isHandsFreeProject,
  type HandsFreeProjectMatcher,
} from "./handsFreeProjectModel";

export async function writeHandsFreeAgentsMd(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.writeFile,
    {
      environmentId,
      input: {
        cwd: workspaceRoot,
        relativePath: "AGENTS.md",
        contents: HANDS_FREE_AGENTS_MD_V2,
      },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    throw error instanceof Error ? error : new Error(String(error));
  }
}

export interface EnsuredHandsFreeProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly created: boolean;
}

/**
 * Resolves the configured Hands-Free project on `environmentId`, reuses an existing
 * `"Hands-Free"` project if present, or creates a new one and initializes its `AGENTS.md` v2.
 */
export async function ensureHandsFreeProject(input: {
  readonly environmentId: EnvironmentId;
  readonly configuredProjectId?: ProjectId | null;
}): Promise<EnsuredHandsFreeProject> {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const existing = findHandsFreeProject(
    projects,
    input.environmentId,
    input.configuredProjectId ?? null,
  );
  if (existing) {
    if (input.configuredProjectId !== existing.id) {
      await persistHandsFreeProjectSelection(input.environmentId, existing.id);
    }
    return {
      environmentId: input.environmentId,
      projectId: existing.id,
      workspaceRoot: existing.workspaceRoot,
      title: existing.title,
      created: false,
    };
  }

  const created = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.createNew,
    {
      environmentId: input.environmentId,
      input: { name: HANDS_FREE_PROJECT_NAME },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (created._tag === "Failure") {
    const error = squashAtomCommandFailure(created);
    throw error instanceof Error ? error : new Error(String(error));
  }

  const { projectId, workspaceRoot } = created.value;
  await writeHandsFreeAgentsMd(input.environmentId, workspaceRoot);
  await persistHandsFreeProjectSelection(input.environmentId, projectId);
  return {
    environmentId: input.environmentId,
    projectId,
    workspaceRoot,
    title: HANDS_FREE_PROJECT_NAME,
    created: true,
  };
}

async function persistHandsFreeProjectSelection(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): Promise<void> {
  const currentResult = appAtomRegistry.get(mobilePreferencesAtom);
  const currentHandsFree = AsyncResult.isSuccess(currentResult)
    ? normalizeHandsFreePreferences(currentResult.value.handsFree)
    : normalizeHandsFreePreferences(undefined);
  await runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      handsFree: {
        ...currentHandsFree,
        environmentId,
        projectId,
      },
    },
    { reportFailure: false, reportDefect: false },
  );
}
