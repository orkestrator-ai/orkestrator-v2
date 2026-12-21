import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { QuestionText } from "./QuestionText";

afterEach(cleanup);

describe("QuestionText", () => {
  test("keeps Markdown-like plain text and its line breaks verbatim", () => {
    const text = "# Not a heading\n- *not* a list\n\n**still literal**";
    const { container } = renderInAppCommandScope(<QuestionText text={text} />);
    expect(container.textContent).toBe(text);
    expect(container.querySelector("h1, ul, li, em, strong") === null).toBe(true);
    expect(container.querySelector("span")?.className).toContain("whitespace-pre-wrap");
  });

  test("a stray backtick stays readable text", () => {
    const text = "Is `ls` right, or the ` key?";
    const { container } = renderInAppCommandScope(<QuestionText text={text} />);
    expect(container.textContent).toBe("Is ls right, or the ` key?");
    expect(screen.getByText("ls").tagName).toBe("CODE");
  });

  test("Markdown images and links beside code stay inert text", () => {
    const text =
      "Is `pwd` right? ![remote](https://example.com/track.png) ![local](./shot.png) " +
      "![abs](/workspace/shot.png) [link](https://example.com)\n```sh\npwd\n```";
    const { container } = renderInAppCommandScope(<QuestionText text={text} />);
    expect(container.querySelector("img, a, video, audio, source") === null).toBe(true);
    expect(container.textContent).toContain("![remote](https://example.com/track.png)");
    expect(container.textContent).toContain("![abs](/workspace/shot.png)");
    expect(container.querySelector("pre code")?.textContent).toBe("pwd");
  });

  test("a ~~~ fence renders as a code block without its markers", () => {
    const { container } = renderInAppCommandScope(
      <QuestionText text={"Check:\n~~~python\nprint('hi')\n~~~"} />,
    );
    expect(container.querySelector("pre code")?.textContent).toBe("print('hi')");
    expect(container.textContent).not.toContain("~~~");
  });

  test("adds no find root of its own, so the surrounding row stays searchable", () => {
    const { container } = renderInAppCommandScope(
      <QuestionText text={"Run `this`?\n```sh\nls\n```"} />,
    );
    expect(container.querySelector("[data-agent-chat-search-content]") === null).toBe(true);
  });

  test("a stable question id keeps the block's wrap and expansion across remounts", async () => {
    const command = Array.from({ length: 40 }, (_, line) => `echo ${line}`).join("\n");
    const text = `Run?\n\`\`\`sh\n${command}\n\`\`\``;
    const first = renderInAppCommandScope(<QuestionText text={text} questionId="remount-q" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Wrap lines" }));
      fireEvent.click(screen.getByRole("button", { name: "Expand code" }));
    });
    first.unmount();

    renderInAppCommandScope(<QuestionText text={text} questionId="remount-q" />);
    expect(screen.getByRole("button", { name: "Wrap lines" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Collapse code" })).toBeTruthy();
    cleanup();

    renderInAppCommandScope(<QuestionText text={text} questionId="other-q" />);
    expect(screen.getByRole("button", { name: "Wrap lines" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });
});
