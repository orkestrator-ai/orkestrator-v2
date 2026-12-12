import { useState } from "react";
import { CodeBlock } from "../../apps/web/src/components/chat/rich/CodeBlock";

// Transcript code blocks highlighted by the real worker (network-bytes ticket
// 2023): each grammar is a chunk the worker fetches the first time a block
// in that language asks for it. A button adds a block in a second language
// after the first one is highlighted.
const python = ["def greet(name: str) -> str:", '    return f"Hello, {name}"'].join("\n");
const rust = ["fn main() {", '    println!("Hello");', "}"].join("\n");
const go = ["package main", "", "func main() {}"].join("\n");

export function CodeHighlightingFixture() {
  const [more, setMore] = useState<string[]>([]);
  return (
    <main className="min-h-screen space-y-4 bg-background p-4 text-foreground">
      <CodeBlock source={python} language="python" closed blockKey="python" />
      <button onClick={() => setMore((list) => [...list, "rust"])}>Add a Rust block</button>
      <button onClick={() => setMore((list) => [...list, "go"])}>Add a Go block</button>
      {more.map((language) => (
        <CodeBlock
          key={language}
          source={language === "rust" ? rust : go}
          language={language}
          closed
          blockKey={language}
        />
      ))}
    </main>
  );
}
