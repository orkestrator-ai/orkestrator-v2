import { canonicalJson } from "@orkestrator/protocol/canonical-json";
import { useState, useEffect } from "react";
import type { ArtifactTypeDef, GraphTemplateV1 } from "@orkestrator/protocol/graphs/template";
import { GRAPH_TEMPLATE_BOUNDS } from "@orkestrator/protocol/graphs/grammar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { useScopeApi } from "@/hooks/useScopeBackend";
import * as api from "@/lib/backend/graph-templates";
import { GraphTypesEditor } from "./GraphTypeEditor";
import {
  graphTypeRef,
  graphCustomTypeIssues,
  blankGraphCustomType,
  withGraphOutputType,
} from "./graph-designer-types";
import { useGraphEditor } from "./graph-editor-context";
import { CheckboxField, SelectField } from "./graph-form-controls";
import { updateGraphNode } from "./graph-designer-edits";

export type GraphProducer = { id: string; port: string };
export function assignStructure(t: GraphTemplateV1, source: GraphProducer, type: string) {
  const producer = t.nodes.find((n) => n.id === source.id);
  if (producer?.kind !== "agent") return t;
  const before = producer.outputs?.find((p) => p.name === source.port)?.type;
  if (!before || before === type) return t;
  const next = updateGraphNode(t, source.id, (n) =>
    n.kind === "agent"
      ? {
          ...n,
          outputs:
            n.outputs?.map((p) => (p.name === source.port ? withGraphOutputType(p, type) : p)) ??
            [],
        }
      : n,
  );
  // Follow only direct single-source connections. Complex mappings stay visible for repair.
  const reads = (from: { input: string } | { node: string; port?: string }) =>
    "node" in from && from.node === source.id && from.port === source.port;
  const replace = (current: string, zip = false) => {
    const wrap = (name: string) => (producer.replicate && !zip ? "list<" + name + ">" : name);
    return current === wrap(before) ? wrap(type) : current;
  };
  let result = next;
  for (const e of t.edges) {
    if (
      !reads(e.from) ||
      e.transform?.length ||
      t.edges.some(
        (other) => other !== e && other.to.node === e.to.node && other.to.port === e.to.port,
      )
    )
      continue;
    result = updateGraphNode(result, e.to.node, (n) =>
      n.kind !== "agent"
        ? n
        : {
            ...n,
            inputs: (n.inputs ?? []).map((p) =>
              p.name === e.to.port ? { ...p, type: replace(p.type, e.zip) } : p,
            ),
          },
    );
  }
  return {
    ...result,
    outputs: (t.outputs ?? []).map((p) => (reads(p.from) ? { ...p, type: replace(p.type) } : p)),
  };
}

export function copyStructure(list: ArtifactTypeDef[], entry: ArtifactTypeDef) {
  const previous = list.find((d) => graphTypeRef(d) === graphTypeRef(entry));
  if (!previous) return [...list, entry];
  if (canonicalJson(previous) === canonicalJson(entry)) return list;
  return null;
}

function Library({ owner, scope }: { owner: string; scope: "global" | "project" }) {
  const client = useScopeApi(api.createGraphTemplatesApi, api);
  const { template, edit } = useGraphEditor();
  const local = template.types ?? [];
  const [selected, setSelected] = useState("");
  const [example, setExample] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<{ list: ArtifactTypeDef[]; revision: number } | null>(null);
  const entry = local.find((d) => graphTypeRef(d) === selected) ?? local[0];
  useEffect(() => {
    let live = true;
    void client
      .readEditorRecord({ owner, scope })
      .then((row) => {
        if (live) setData({ list: JSON.parse(row.text ?? "[]"), revision: row.revision });
      })
      .catch(() => {
        if (live) setError("Library unavailable. Template structures are still editable.");
      });
    return () => {
      live = false;
    };
  }, [client, owner, scope, refresh]);
  async function save(list: ArtifactTypeDef[], note: string) {
    if (!data || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await client.writeEditorRecord(
        { scope, owner },
        JSON.stringify(list),
        data.revision,
      );
      setData({ list, revision: result.revision });
      setMessage(note);
    } catch {
      setError("Could not save. Refresh the library to check for changes, then retry.");
    } finally {
      setBusy(false);
    }
  }
  const exporting = entry ? { ...entry } : null;
  if (exporting && !example) delete exporting.example;
  return (
    <div className="grid gap-3 text-xs">
      {error ? (
        <p role="alert" className="text-failure">
          {error}{" "}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setError("");
              setRefresh((r) => r + 1);
            }}
          >
            Refresh
          </Button>
        </p>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
      {!data && !error ? (
        <div
          role="status"
          aria-label="Loading structures"
          className="h-20 rounded bg-muted animate-pulse"
        />
      ) : null}
      {data && entry && exporting ? (
        <div className="grid gap-2 rounded-md border border-border p-3">
          <SelectField
            label="Structure from this template"
            value={graphTypeRef(entry)}
            options={local.map((d) => ({
              value: graphTypeRef(d),
              label: d.label ?? graphTypeRef(d),
            }))}
            onChange={(id) => {
              setSelected(id);
              setExample(false);
            }}
          />
          {entry.example !== undefined ? (
            <CheckboxField label="Include example data" checked={example} onChange={setExample} />
          ) : null}
          <details open={example}>
            <summary className="cursor-pointer">Review export</summary>
            <pre className="max-h-48 overflow-auto">{JSON.stringify(exporting, null, 2)}</pre>
          </details>
          <Button
            size="sm"
            disabled={busy || !!graphCustomTypeIssues(exporting, template).issues.length}
            onClick={() => {
              const list = copyStructure(data.list, exporting);
              if (!list) {
                setError(
                  "This version already has a different definition. Change the name or version in this template first.",
                );
                return;
              }
              void save(list, "Available in the " + scope + " library.");
            }}
          >
            Export to {scope} library
          </Button>
        </div>
      ) : null}
      {data && !data.list.length ? <p>No structures in this library yet.</p> : null}
      {data?.list.map((d, index) => (
        <div key={graphTypeRef(d)} className="rounded border border-border p-2">
          <details>
            <summary className="cursor-pointer font-medium">
              {graphTypeRef(d)} · {Object.keys(d.schema.properties ?? {}).join(", ")}
            </summary>
            <pre className="max-h-52 overflow-auto">{JSON.stringify(d, null, 2)}</pre>
          </details>
          <div className="mt-2 flex gap-2">
            <Button
              size="sm"
              disabled={busy || local.length >= GRAPH_TEMPLATE_BOUNDS.maxTypes}
              onClick={() => {
                const list = copyStructure(local, d);
                if (!list) {
                  setError(
                    "A different definition uses this name and version. Rename it or change its version first.",
                  );
                  return;
                }
                if (list !== local) edit("Import structure", (t) => ({ ...t, types: list }));
                setError("");
                setMessage(
                  graphTypeRef(d) +
                    (list === local ? " already matches." : " copied into this template."),
                );
              }}
            >
              Use in template
            </Button>
            <details>
              <summary className="cursor-pointer py-2">Remove…</summary>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void save(
                    data.list.filter((_, i) => i !== index),
                    "Removed from library. Existing copies are unaffected.",
                  )
                }
              >
                Confirm removal
              </Button>
            </details>
          </div>
        </div>
      ))}
    </div>
  );
}
export function GraphStructures({
  source,
  initialIndex,
}: {
  source?: GraphProducer;
  initialIndex?: number;
}) {
  const { template, edit, projectId } = useGraphEditor();
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [tab, setTab] = useState("template");
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        size="sm"
        variant="outline"
        disabled={
          !!source &&
          initialIndex === undefined &&
          (template.types?.length ?? 0) >= GRAPH_TEMPLATE_BOUNDS.maxTypes
        }
        onClick={() => {
          setTab("template");
          setIndex(initialIndex ?? (source ? (template.types?.length ?? 0) : 0));
          if (source && initialIndex === undefined)
            edit("Define output structure", (t) => {
              const def = blankGraphCustomType((t.types ?? []).map((d) => d.name));
              delete def.example;
              return assignStructure(
                { ...t, types: [...(t.types ?? []), def] },
                source,
                graphTypeRef(def),
              );
            });
          setOpen(true);
        }}
      >
        {source ? (initialIndex === undefined ? "Define fields" : "Edit fields") : "Structures"}
      </Button>
      <DialogContent size="2xl" className="max-h-[86vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Data structures</DialogTitle>
          <DialogDescription>
            Changes apply to every use in this template. Library copies are independent.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-1">
          {["template", "global", ...(projectId ? ["project"] : [])].map((key) => (
            <Button
              key={key}
              size="sm"
              aria-pressed={tab === key}
              variant={tab === key ? "secondary" : "ghost"}
              onClick={() => setTab(key)}
            >
              {key === "template"
                ? "This template"
                : key === "global"
                  ? "Global library"
                  : "Project library"}
            </Button>
          ))}
        </div>
        {tab === "template" ? (
          <GraphTypesEditor initialIndex={index} />
        ) : (
          <Library
            key={tab + projectId}
            owner={tab === "global" ? "" : projectId!}
            scope={tab === "global" ? "global" : "project"}
          />
        )}
        <Button size="sm" onClick={() => setOpen(false)}>
          Done
        </Button>
      </DialogContent>
    </Dialog>
  );
}
