/**
 * What a coordinator is told when it names an environment its project does not
 * have. One text for a deleted environment, one that never existed and one of
 * another project, so an answer never tells which of them it was.
 */
export function missingEnvironmentMessage(
  environmentId: string,
  node?: { nodeId: string; name: string },
): string {
  const id = environmentId.slice(0, 100);
  return node
    ? `This project has no environment ${id} on ${node.name}. It may have been deleted: call list_environments with nodeId ${node.nodeId} to see those that exist there.`
    : `This project has no environment ${id} on this machine. It may have been deleted, or be on another machine: call list_environments to see those that exist.`;
}
