import { useCallback, useRef, useState } from "react";
import { NativeComposeDock } from "../../apps/web/src/components/chat/NativeComposeDock";
import { NativeComposeBar } from "../../apps/web/src/components/chat/NativeComposeBar";
import { FileMentionMenu } from "../../apps/web/src/components/chat/FileMentionMenu";
import type { MentionableInputRef } from "../../apps/web/src/components/chat/MentionableInput";
import { createFileMention, useFileMentions } from "../../apps/web/src/hooks/useFileMentions";
import type { FileCandidate, FileMention } from "../../apps/web/src/types";

const studio = { nodeId: "bk_studio", name: "Studio" };
const alpha = { nodeId: "bk_alpha", name: "Alpha" };
const game = { key: "github.com/org/game", name: "org/game" };

/** The home directory as the menu lists it, with same-name rows told apart. */
const rows: FileCandidate[] = [
  {
    filename: "org/game",
    relativePath: "",
    project: { ...game, machines: [studio, alpha] },
  },
  {
    filename: "Tools",
    relativePath: "",
    project: {
      key: '["bk_studio","project","a"]',
      name: "Tools",
      machines: [studio],
      hint: "project a",
    },
  },
  {
    filename: "Tools",
    relativePath: "",
    project: {
      key: '["bk_studio","project","b"]',
      name: "Tools",
      machines: [studio],
      hint: "project b",
    },
  },
  ...[
    ["build", "fix/map", "bk_studio", "Studio", undefined],
    ["build", "fix/remote", "bk_alpha", "Alpha", undefined],
    ["review", "main", "bk_alpha", "Alpha", "unconfirmed"],
  ].map(([name, branch, nodeId, nodeName, status], index) => ({
    filename: name!,
    relativePath: "",
    environment: {
      id: `worker-${index}`,
      name: name!,
      branch: branch!,
      nodeId: nodeId!,
      nodeName: nodeName!,
      project: game,
      ...(status ? { status: status as "unconfirmed" } : {}),
    },
  })),
  ...Array.from({ length: 12 }, (_, index) => ({
    filename: `file-${index}.ts`,
    relativePath: `src/file-${index}.ts`,
  })),
];

/** A centered home composer in a short pane, as the main conversation opens. */
export function HomeMentionDockFixture() {
  const [text, setText] = useState("");
  const [mentions, setMentions] = useState<FileMention[]>([]);
  const inputRef = useRef<MentionableInputRef>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchFiles = useCallback(() => rows, []);
  const menu = useFileMentions({ searchFiles });
  const select = (file: FileCandidate) => {
    menu.closeMenu({ suppressReopenFor: file.filename });
    inputRef.current?.insertMention(createFileMention(file));
  };
  return (
    <main className="flex h-screen items-center justify-center bg-background p-4 text-foreground">
      <section
        data-testid="home-pane"
        className="relative w-full max-w-3xl overflow-hidden rounded-lg border border-border"
        style={{ height: 420 }}
      >
        <NativeComposeDock centered>
          <NativeComposeBar
            inputRef={inputRef}
            inputContainerRef={containerRef}
            text={text}
            mentions={mentions}
            onTextAndMentionsChange={(nextText, nextMentions) => {
              setText(nextText);
              setMentions(nextMentions);
            }}
            onCursorPositionChange={menu.handleCursorChange}
            onKeyDown={(event) => {
              if (menu.handleKeyDown(event, select)) event.preventDefault();
            }}
            attachments={[]}
            onRemoveAttachment={() => {}}
            placeholder="Message Orkestrator"
            primaryControls={null}
            menus={
              <FileMentionMenu
                homeDirectory
                open={menu.isMenuOpen}
                files={menu.filteredFiles}
                selectedIndex={menu.selectedIndex}
                onSelect={select}
                onClose={() => menu.closeMenu()}
              />
            }
            onSend={() => {}}
          />
        </NativeComposeDock>
      </section>
    </main>
  );
}
