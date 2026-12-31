/** The addresses and ports of one direction of a tracked flow. */
type Tuple = Partial<Record<"src" | "dst" | "sport" | "dport", string>>;

/**
 * The two directions of one line of `conntrack -L`: as first sent, and the
 * reply it expects. Flags (`[UNREPLIED]`) and, with connection accounting on,
 * counters stand between and after them, so fields are read by name.
 */
function flowTuples(line: string): [Tuple, Tuple] {
  const tuples: [Tuple, Tuple] = [{}, {}];
  for (const [, key, value] of line.matchAll(/\b(src|dst|sport|dport)=(\S+)/g)) {
    const field = key as keyof Tuple;
    tuples[tuples[0][field] === undefined ? 0 : 1][field] = value;
  }
  return tuples;
}

/**
 * The source ports of the DNS queries `resolver` answers itself, from the
 * output of `conntrack -L`. A client's query to it that was redirected to the
 * name-check daemon expects its reply from the daemon's address, and is left
 * out.
 */
export function directQueryPorts(records: string, resolver: string): number[] {
  return records.split("\n").flatMap((line) => {
    const [original, reply] = flowTuples(line);
    return original.dst === resolver && original.dport === "53" && reply.src === resolver
      ? [Number(original.sport)]
      : [];
  });
}
