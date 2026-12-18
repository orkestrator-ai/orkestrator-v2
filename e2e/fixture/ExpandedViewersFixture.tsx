import { useState } from "react";
import { SourceViewerDialog } from "../../apps/web/src/components/chat/rich/CodeBlockViewer";
import { FilePreview } from "../../apps/web/src/components/chat/rich/FilePreview";
import { MediaGalleryDialog } from "../../apps/web/src/components/chat/rich/MediaGallery";
import { MermaidBlock } from "../../apps/web/src/components/chat/rich/MermaidBlock";
import { RichTable } from "../../apps/web/src/components/chat/rich/RichTable";
import { setMermaidRenderer } from "../../apps/web/src/lib/chat/rich-markdown/mermaid-render";
import { Toaster } from "../../apps/web/src/components/ui/sonner";
import { ImageFilePreview } from "../../apps/web/src/components/terminal/ImageFilePreview";

// Only the backend diagram renderer is replaced; the real preview, sanitizer,
// expansion controls and dialog sizing run in the browser.
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="50">Input to output</text></svg>';
setMermaidRenderer(async () => ({
  ok: true,
  svg,
  diagramType: "flowchart",
  rendererVersion: "width-fixture",
  svgBytes: svg.length,
  svgElements: 2,
  edges: 1,
  renderDigest: "width-fixture",
}));
// An intrinsic size larger than the viewport exercises the gallery's fit scale.
const gallerySvg = svg.replace("<svg ", '<svg width="1600" height="800" ');
// A very tall image fits below the usual 5% minimum zoom (`?image=tall`).
const tallSvg = svg.replace("<svg ", '<svg width="400" height="20000" ');
const image = `data:image/svg+xml,${encodeURIComponent(
  new URLSearchParams(window.location.search).get("image") === "tall" ? tallSvg : gallerySvg,
)}`;
const galleryItems = [{ title: "Width fixture", element: () => null, load: async () => image }];
const tableCell = "Old  Town, UK\tEast";

export function ExpandedViewersFixture() {
  const [open, setOpen] = useState(false);
  const viewer = new URLSearchParams(window.location.search).get("viewer");
  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <Toaster />
      {viewer === "source" ? (
        <>
          <button onClick={() => setOpen(true)}>Expand source</button>
          <SourceViewerDialog
            open={open}
            onOpenChange={setOpen}
            title="Expanded source"
            source={"source text ".repeat(100)}
          />
        </>
      ) : viewer === "file" ? (
        <FilePreview
          name="fixture.txt"
          reference={{
            path: "fixture.txt",
            fileUrl: `data:text/plain;base64,${btoa("File preview contents")}`,
          }}
        />
      ) : viewer === "gallery" ? (
        <>
          <button onClick={() => setOpen(true)}>Open gallery</button>
          <MediaGalleryDialog
            items={galleryItems}
            initialIndex={0}
            initialSource={image}
            open={open}
            onOpenChange={setOpen}
          />
        </>
      ) : viewer === "image-tab" ? (
        // A split pane of `?width=` pixels (resizable by the spec) holding an
        // image file tab, as a linked workspace screenshot opens.
        <div
          data-testid="image-pane"
          className="relative overflow-hidden"
          style={{
            width: Number(new URLSearchParams(window.location.search).get("width") ?? 800),
            height: 400,
          }}
        >
          <ImageFilePreview
            filePath=".orkestrator/previews/linked-screenshot.png"
            src={image}
            isActive
            backgroundColor="#e5e7eb"
            onError={() => undefined}
          />
        </div>
      ) : viewer === "mermaid" ? (
        <MermaidBlock
          source={"flowchart TD\nA[Input] --> B[Output]"}
          closed
          blockKey="width-diagram"
        />
      ) : viewer === "table" ? (
        <RichTable
          blockKey="width-table"
          model={{
            header: ["Name", "Value"],
            rows: [[tableCell, "Contents"]],
            align: [null, null],
          }}
          markdownSource={null}
          partial={false}
        >
          <thead>
            <tr>
              <th>Name</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>{tableCell}</td>
              <td>Contents</td>
            </tr>
          </tbody>
        </RichTable>
      ) : null}
    </main>
  );
}
