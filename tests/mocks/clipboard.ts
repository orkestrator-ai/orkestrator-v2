/**
 * Shared mock functions for @/lib/native/clipboard.
 *
 * Registered once in tests/setup.ts so that every test file shares the same
 * mock instances.  Individual tests configure behaviour via mockImplementation
 * in their beforeEach blocks.
 */
import { mock } from "bun:test";

export const mockReadImage = mock(() => Promise.reject(new Error("no image")) as Promise<unknown>);
export const mockReadText = mock(() => Promise.resolve(""));
export const mockWriteText = mock(async (_text?: string, _isCurrent?: () => boolean) => {});
/** Awaits the pending text, as the real write does, so a failed read rejects. */
export const mockWritePendingText = mock(
  async (text: Promise<string>, _isCurrent?: () => boolean) => {
    await text;
  },
);
