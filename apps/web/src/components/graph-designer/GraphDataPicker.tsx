import { useState } from "react";
import { graphPromptScope } from "@orkestrator/protocol/graphs/prompts";
import type { GraphAgentNode } from "@orkestrator/protocol/graphs/template";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useGraphEditor } from "./graph-editor-context";
import { graphAvailableSources } from "./GraphQuickSteps";
import {
  graphPromptVariableSuggestions,
  type GraphPromptSuggestion,
} from "./graph-designer-prompt";
import { FIELD_CLASS } from "./graph-form-controls";

type Source = ReturnType<typeof graphAvailableSources>[number];
type Props = {
  node: GraphAgentNode;
  suggestions: GraphPromptSuggestion[];
  insert: (tag: string, source?: Source) => void;
};
export function GraphDataPicker(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" className="justify-start">
          Insert data…
        </Button>
      </DialogTrigger>
      <DialogContent size="lg" className="max-h-[86vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Insert data</DialogTitle>
          <DialogDescription>
            Choose a field for the prompt. Connect and insert adds a path for the whole result.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <Choices
            {...props}
            insert={(tag, source) => {
              setOpen(false);
              props.insert(tag, source);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function fieldLabel(item: GraphPromptSuggestion) {
  return item.label.replace(/^> input\./, "Entire ").replace(/^input\./, "");
}

function Choices({ node, suggestions, insert }: Props) {
  const { template, library } = useGraphEditor();
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const items: { item: GraphPromptSuggestion; group: string; source?: Source }[] = [];
  function add(item: GraphPromptSuggestion, group: string, source?: Source) {
    if ((group + " " + fieldLabel(item) + " " + item.detail).toLowerCase().includes(search))
      items.push({ item, group, source });
  }
  const inputs = new Map<string, string>();
  for (const edge of template.edges) {
    if (edge.to.node !== node.id) continue;
    const from = edge.from;
    inputs.set(
      edge.to.port,
      "input" in from
        ? "Start · " + from.input
        : (template.nodes.find((n) => n.id === from.node)?.label || from.node) + " · " + from.port,
    );
  }
  for (const s of suggestions) {
    const port = /^(?:> )?input\.([^.]+)/.exec(s.insert)?.[1];
    add(
      s,
      port
        ? (inputs.get(port) ?? "Input · " + port)
        : s.insert.startsWith("params.")
          ? "At launch"
          : "Run context",
    );
  }
  for (const source of graphAvailableSources(template, library, node)) {
    const scope = graphPromptScope({
      node: { ...node, inputs: [source.port] },
      template,
      library,
      listItems: {},
    });
    for (const item of graphPromptVariableSuggestions(scope)) {
      if (/^(?:> )?input\./.test(item.insert)) add(item, source.label, source);
    }
  }
  return (
    <div className="grid gap-2">
      <input
        type="search"
        aria-label="Search fields"
        placeholder="Search nodes, fields or types"
        className={FIELD_CLASS}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="max-h-[48vh] overflow-y-auto">
        {!items.length ? (
          <p role="status" className="text-xs p-2">
            No matching fields.
          </p>
        ) : null}
        {items.slice(0, 200).map(({ item, group, source }, index) => (
          <div key={index}>
            {items[index - 1]?.group !== group || source !== items[index - 1]?.source ? (
              <h4 className="text-xs px-2 pt-3 pb-1 font-medium">{group}</h4>
            ) : null}
            <button
              type="button"
              className="flex w-full items-center p-2 gap-2 rounded-md text-left text-xs hover:bg-accent focus-visible:bg-accent"
              onClick={() => insert(item.insert, source)}
            >
              <span className="min-w-0 flex-1 break-words">
                {fieldLabel(item)} <span className="text-muted-foreground">· {item.detail}</span>
              </span>
              {source ? <span className="text-primary">Connect and insert</span> : null}
            </button>
          </div>
        ))}
        {items.length > 200 ? (
          <p className="text-xs p-2">Showing the first 200 results. Search to narrow the list.</p>
        ) : null}
      </div>
    </div>
  );
}
