import { useState } from "react";
import { FileConflictDiff } from "../../apps/web/src/components/terminal/FileConflictDiff";
import { MonacoFileEditor } from "../../apps/web/src/components/terminal/MonacoFileEditor";

export function MonacoConflictFixture() {
  const [showComparison, setShowComparison] = useState(true);
  const [mine, setMine] = useState("My draft");
  const [value, setValue] = useState("A separate file");
  const [comparisonSaves, setComparisonSaves] = useState(0);
  const [fileSaves, setFileSaves] = useState(0);

  return (
    <main className="h-screen bg-background p-4 text-foreground">
      <button onClick={() => setShowComparison((visible) => !visible)}>Toggle comparison</button>
      <output aria-label="Comparison saves">{comparisonSaves}</output>
      <output aria-label="File saves">{fileSaves}</output>
      {showComparison && (
        <section aria-label="Conflict comparison" className="h-64">
          <FileConflictDiff
            language="plaintext"
            disk="On disk"
            mine={mine}
            onChange={setMine}
            onSave={() => setComparisonSaves((count) => count + 1)}
          />
        </section>
      )}
      <section aria-label="Separate file" className="h-64">
        <MonacoFileEditor
          language="plaintext"
          value={value}
          onChange={setValue}
          onSave={() => setFileSaves((count) => count + 1)}
          isActive
        />
      </section>
    </main>
  );
}
