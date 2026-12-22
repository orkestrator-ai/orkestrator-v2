import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import { FindBar } from "../../apps/web/src/components/ui/find-bar";
import {
  isTerminalFindShortcut,
  useTerminalFind,
} from "../../apps/web/src/components/terminal/use-terminal-find";
import { createXtermTerminal } from "../../apps/web/src/lib/terminal-xterm";

const ROWS = Array.from({ length: 200 }, (_, index) =>
  index % 50 === 0
    ? `\x1b[31merror\x1b[0m: build step ${index} failed`
    : `ok: build step ${index} passed`,
);

/** The real terminal, search add-on and find bar, without a shell behind them. */
export function TerminalFindFixture() {
  const [{ terminal, fitAddon }] = useState(() =>
    createXtermTerminal({}, 1_000, { environmentId: "fixture", tabId: "fixture" }),
  );
  const hostRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(true);
  const [ready, setReady] = useState(false);
  const [selection, setSelection] = useState("");
  const [viewportRow, setViewportRow] = useState(0);
  const [sent, setSent] = useState("");
  const find = useTerminalFind(terminal, active);
  const openFind = find.open;

  useEffect(() => {
    // StrictMode runs this twice; the terminal outlives both.
    if (terminal.element) return;
    terminal.open(hostRef.current!);
    fitAddon.fit();
    terminal.onSelectionChange(() => setSelection(terminal.getSelection()));
    terminal.onScroll(setViewportRow);
    terminal.onData((data) => setSent((value) => value + JSON.stringify(data)));
    terminal.write(ROWS.join("\r\n"), () => {
      setViewportRow(terminal.buffer.active.viewportY);
      setReady(true);
    });
    terminal.focus();
  }, [fitAddon, terminal]);

  useEffect(() => {
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !isTerminalFindShortcut(event)) return true;
      event.preventDefault();
      openFind();
      return false;
    });
  }, [openFind, terminal]);

  return (
    <main className="p-4">
      <div className="mb-4 flex gap-4">
        <button onClick={() => terminal.write("\r\nerror: a new failure arrived")}>
          Write output
        </button>
        <button onClick={() => setActive((value) => !value)}>Toggle tab</button>
        <button onClick={openFind}>Find</button>
      </div>
      <div data-testid="terminal-pane" className="relative h-96 w-full overflow-hidden">
        {find.isOpen && (
          <FindBar
            {...find.bar}
            label="Find in terminal"
            inputLabel="Find in terminal"
            enterMoves="previous"
          />
        )}
        <div ref={hostRef} data-testid="terminal-host" className="absolute inset-0" />
      </div>
      <output data-testid="terminal-ready">{String(ready)}</output>
      <output data-testid="terminal-selection">{selection}</output>
      <output data-testid="terminal-viewport-row">{viewportRow}</output>
      <output data-testid="terminal-sent">{sent}</output>
    </main>
  );
}
