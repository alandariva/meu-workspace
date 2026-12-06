type TerminalOwner = { projectId: string | null };

/** Terminal ownership is fixed at creation. A removed project leaves its shells accessible without a project. */
export function terminalProject<P extends { id: string }>(terminal: TerminalOwner, projects: readonly P[]): P | null {
  return projects.find((p) => p.id === terminal.projectId) || null;
}

export function terminalsInProject<T extends TerminalOwner>(terminals: readonly T[], projectId: string | null, projects: readonly { id: string }[]): T[] {
  return terminals.filter((terminal) => (terminalProject(terminal, projects)?.id ?? null) === projectId);
}

export function activeTerminalKey(terminals: readonly { key: string }[], selection?: string): string | null {
  return terminals.find((terminal) => terminal.key === selection)?.key ?? terminals.at(-1)?.key ?? null;
}
