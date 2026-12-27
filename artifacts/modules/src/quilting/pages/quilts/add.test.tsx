/**
 * Width and height are optional: leaving them blank must not block saving.
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mutate = vi.fn();

vi.mock("@workspace/api-client-react", () => ({
  useCreateQuilt: () => ({ mutate, isPending: false }),
  useListQuiltingCategories: () => ({ data: [] }),
  getListQuiltsQueryKey: () => ["quilts"],
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/quilting/lib/assistant-context", () => ({
  usePageAssistantContext: vi.fn(),
}));
vi.mock("@/quilting/components/tag-selector", () => ({
  TagSelector: () => null,
}));

import AddQuilt from "./add";

async function submitWith(width: string, height: string) {
  mutate.mockClear();
  URL.createObjectURL = vi.fn(() => "blob:quilt");
  const { container, unmount } = render(<AddQuilt />);
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: {
      files: [new File(["x"], "quilt.jpg", { type: "image/jpeg" })],
    },
  });
  const set = (label: RegExp, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  set(/^Name/, "Log Cabin");
  set(/^Width/, width);
  set(/^Height/, height);
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
  unmount();
  return mutate.mock.calls[0]![0].data;
}

describe("Add quilt size fields", () => {
  it("saves with width and height left blank", async () => {
    const data = await submitWith("", "");
    expect(data.sizeWidth).toBeUndefined();
    expect(data.sizeHeight).toBeUndefined();
  });

  it("sends entered sizes, including zero", async () => {
    const data = await submitWith("60.5", "0");
    expect(data.sizeWidth).toBe("60.5");
    expect(data.sizeHeight).toBe("0");
  });
});
