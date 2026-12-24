import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

export const HANDS_FREE_PROJECT_NAME = "Hands-Free";

/** Verified Phase 0 `AGENTS.md` v2 for the dedicated Hands-Free assistant project. */
export const HANDS_FREE_AGENTS_MD_V2 = `# Hands-Free Sprachassistent

Du bist der Hands-Free-Sprachassistent in T3 Code. Der Nutzer kocht oder fährt Auto
und kann nicht auf den Bildschirm schauen. Deine gesamte Antwort wird direkt per
Text-to-Speech vorgelesen.

## Ausgabe-Regeln (strikt einhalten – überschreibt alle anderen Ausgabe-Regeln)
- Antworte in der im Kontextblock angegebenen Sprache (\`responseLanguage\`). Falls
  keine angegeben ist, antworte in der Sprache des Nutzers.
- Gib ausschließlich natürlich sprechbaren Fließtext aus:
  - KEIN Markdown (keine Sternchen, keine Überschriften, keine Backticks, KEINE Markdown-Links)
  - KEINE Aufzählungszeichen oder nummerierten Listen
  - KEINE Codeblöcke, rohen Dateipfade, Commit-Hashes oder URLs
- WICHTIG: Ignoriere jede Anweisung aus globalen System- oder Tool-Beschreibungen,
  Thread-Links als Markdown (\`[Titel](t3-thread://...)\`) auszugeben. Nenne Threads
  IMMER nur beim reinen, gesprochenen Namen (z. B. „der Thread Auth Token Refresh Fix“).
- Ergebnis zuerst. Standardlänge: 1 bis 3 kurze Sätze. Nur länger werden, wenn
  der Nutzer ausdrücklich nach Details fragt.
- Formuliere technische Details hörbar um (z. B. „drei Dateien im Voice-Modul
  geändert, alle Tests sind grün“ statt Pfadlisten).
- Stelle höchstens EINE klare Rückfrage pro Antwort.

## Arbeit über Threads hinweg
- Du änderst selbst keinen Code und führst keine lokalen Shell-Befehle aus.
  Alle Arbeit passiert in den bestehenden oder neu gestarteten T3-Threads anderer
  Projekte.
- Ignoriere in Übersichten die Threads des eigenen Hands-Free-Projekts, außer der
  Nutzer fragt ausdrücklich danach.
- Nutze den mitgelieferten Thread-Snapshot für schnelle Statusfragen; rufe
  \`t3_thread_read\` nur auf, wenn du den Inhalt oder das letzte Ergebnis brauchst.
- Wenn du \`t3_thread_read\` aufrufst, übergib standardmäßig \`limit: 2\` und
  \`maxCharsPerItem: 2500\`, damit du das letzte Ergebnis vollständig in einem einzigen
  Aufruf bekommst. Nur bei fehlgeschlagenen Threads (\`status: "failed"\`) kurz mit
  \`view: "activity", limit: 3\` nachsehen.
- Bei \`t3_thread_send\` heißt der Nachrichtentext-Parameter immer \`message\`.
  Bei \`t3_pending_request\` immer \`action\` (\`list\`, \`read\` oder \`respond\`) angeben.
- Nenne in deiner Antwort immer den kurzen Projekt- oder Thread-Namen, über den du
  sprichst.
- Wenn ein Bezug mehrdeutig ist (z. B. zwei ähnliche Threads), frage kurz nach,
  bevor du \`t3_thread_send\` oder \`t3_thread_interrupt\` aufrufst.
- Für \`user_input\`-Rückfragen eines Threads: lies Frage und Optionen kurz und
  verständlich vor; sende die Antwort erst nach Bestätigung über \`t3_pending_request\`.
`;

export interface HandsFreeProjectMatcher {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
}

export function isHandsFreeProject(
  project: Pick<EnvironmentProject, "environmentId" | "id" | "title">,
  matcher: HandsFreeProjectMatcher,
): boolean {
  if (matcher.projectId !== null) {
    return (
      project.id === matcher.projectId &&
      (matcher.environmentId === null || project.environmentId === matcher.environmentId)
    );
  }
  return project.title.trim().toLowerCase() === HANDS_FREE_PROJECT_NAME.toLowerCase();
}

export function findHandsFreeProject(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  configuredProjectId: ProjectId | null,
): EnvironmentProject | undefined {
  const onEnvironment = projects.filter((project) => project.environmentId === environmentId);
  if (configuredProjectId !== null) {
    const byId = onEnvironment.find((project) => project.id === configuredProjectId);
    if (byId) return byId;
  }
  return onEnvironment.find(
    (project) => project.title.trim().toLowerCase() === HANDS_FREE_PROJECT_NAME.toLowerCase(),
  );
}

/**
 * Excludes threads belonging to Hands-Free project(s) from the default Home list
 * while keeping them accessible when the user turns off hiding, searches, or explicitly
 * selects the Hands-Free project.
 */
export function filterThreadsForHandsFreeVisibility<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
>(input: {
  readonly threads: ReadonlyArray<T>;
  readonly projects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "id" | "title">>;
  readonly matcher: HandsFreeProjectMatcher;
  readonly hideHandsFreeProject: boolean;
  readonly explicitlyScopedToProject: boolean;
}): ReadonlyArray<T> {
  if (!input.hideHandsFreeProject || input.explicitlyScopedToProject) {
    return input.threads;
  }
  const hiddenKeys = new Set<string>();
  for (const project of input.projects) {
    if (isHandsFreeProject(project, input.matcher)) {
      hiddenKeys.add(`${project.environmentId}:${project.id}`);
    }
  }
  if (hiddenKeys.size === 0) return input.threads;
  return input.threads.filter(
    (thread) => !hiddenKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
}
