import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { HighlightResponse } from "../../apps/web/src/lib/chat/highlighter/protocol";

export async function packagedWorkerAssets(webRoot: string) {
  const assets = path.join(webRoot, "assets");
  const names = await readdir(assets);
  const highlights = names.filter((name) => /^highlight\.worker-[\w-]+\.js$/.test(name));
  if (highlights.length !== 1 || !highlights[0]) {
    throw new Error("Expected one packaged highlight worker");
  }
  const monaco: { label: string; name: string }[] = [];
  for (const label of ["editor", "css", "html", "json", "ts"]) {
    const candidates = names.filter(
      (name) => name.startsWith(`${label}.worker-`) && name.endsWith(".js"),
    );
    // Vite emits both the ?worker constructor and its worker entry.
    const wrappers = (
      await Promise.all(
        candidates.map(async (name) => ({
          name,
          source: await readFile(path.join(assets, name), "utf8"),
        })),
      )
    ).filter(({ source }) => /^function \w+\(\w*\)\{return new Worker\(/.test(source));
    if (wrappers.length !== 1 || !wrappers[0]) {
      throw new Error(`Expected one packaged Monaco ${label} worker constructor`);
    }
    monaco.push({ label, name: wrappers[0].name });
  }
  return { highlight: highlights[0], monaco };
}

/** Runs inside the shipping window, with its real file URL and CSP. */
export async function probePackagedWorkers({
  highlight,
  monaco,
}: Awaited<ReturnType<typeof packagedWorkerAssets>>) {
  function request<T>(worker: Worker, message: object, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${label} worker did not answer`)), 15_000);
      worker.onmessage = (event: MessageEvent<T>) => {
        clearTimeout(timeout);
        resolve(event.data);
      };
      worker.onerror = () => {
        clearTimeout(timeout);
        reject(new Error(`${label} worker failed to load`));
      };
      worker.postMessage(message);
    }).finally(() => worker.terminate());
  }

  const asset = (name: string) => new URL(`./assets/${name}`, location.href).href;
  const colorCounts = await Promise.all(
    [
      { id: 1, lang: "python", code: "def greet():\n    return 42" },
      { id: 2, lang: "rust", code: "fn main() { let value = 42; }" },
    ].map(async (input) => {
      const worker = new Worker(asset(highlight), { type: "module" });
      const reply = await request<HighlightResponse>(
        worker,
        { ...input, theme: "dark" },
        input.lang,
      );
      if (!reply.ok || reply.id !== input.id)
        throw new Error(`Highlighting failed for ${input.lang}`);
      return reply.lines.flat().filter((token) => token.s).length;
    }),
  );
  const createData: Record<string, object> = {
    css: { options: {}, languageId: "css" },
    html: { languageSettings: {}, languageId: "html" },
    json: { languageSettings: { schemas: [] }, languageId: "json" },
    ts: { compilerOptions: {}, extraLibs: {} },
  };
  const monacoReady = await Promise.all(
    monaco.map(async ({ label, name }) => {
      const { default: WorkerFactory } = (await import(asset(name))) as {
        default: new () => Worker;
      };
      const worker = new WorkerFactory();
      // Monaco's language workers expect an initial ignored message and their
      // createData before the editor sends the default-channel handshake.
      worker.postMessage("ignore");
      worker.postMessage(createData[label]);
      const reply = await request<{ type: number; seq: string; vsWorker: number; err?: unknown }>(
        worker,
        { type: 0, req: "1", vsWorker: 1, channel: "default", method: "$initialize", args: [1] },
        name,
      );
      return reply.type === 1 && reply.seq === "1" && reply.vsWorker === 1 && !reply.err;
    }),
  );
  return { protocol: location.protocol, colorCounts, monacoReady };
}
