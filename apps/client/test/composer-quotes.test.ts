import { describe, expect, it } from "vitest";
import {
  composeTextWithQuotes,
  createComposerQuotes,
  formatQuoteMarkdown,
  parseQuotedUserMessage,
  type ComposerQuoteItem,
} from "../src/lib/composer-quotes";

describe("composer quotes store and serialization", () => {
  it("adds, deduplicates, removes, clears, and persists quote cards", () => {
    let saved: Record<string, ComposerQuoteItem[]> = {};
    let seq = 0;
    const store = createComposerQuotes(
      {
        load: () => saved,
        save: (next) => {
          saved = next;
        },
      },
      () => `q-${++seq}`,
    );

    const first = store.getState().add("s1", "  hello\r\nworld  ", "Agent");
    expect(first).toEqual({ id: "q-1", text: "hello\nworld", source: "Agent" });
    // Duplicate text returns existing item without adding a second card.
    const dup = store.getState().add("s1", "hello\nworld");
    expect(dup?.id).toBe("q-1");
    expect(store.getState().read("s1")).toHaveLength(1);

    const second = store.getState().add("s1", "second snippet");
    expect(second?.id).toBe("q-2");
    expect(store.getState().read("s1")).toHaveLength(2);
    expect(saved.s1).toHaveLength(2);

    store.getState().remove("s1", "q-1");
    expect(store.getState().read("s1").map((item) => item.id)).toEqual(["q-2"]);

    store.getState().clear("s1");
    expect(store.getState().read("s1")).toEqual([]);
    expect(saved.s1).toBeUndefined();
  });

  it("serializes attached quotes into canonical Markdown blockquotes", () => {
    expect(formatQuoteMarkdown("line 1\nline 2")).toBe("> line 1\n> line 2");
    expect(
      composeTextWithQuotes(
        [
          { id: "1", text: "alpha\nbeta" },
          { id: "2", text: "gamma" },
        ],
        "Please explain both.",
      ),
    ).toBe("> alpha\n> beta\n\n> gamma\n\nPlease explain both.");
    expect(composeTextWithQuotes([{ id: "1", text: "only quote" }], "")).toBe("> only quote");
    expect(composeTextWithQuotes([], "plain reply")).toBe("plain reply");
  });

  it("parses leading blockquote cards out of sent user messages cleanly", () => {
    expect(parseQuotedUserMessage("plain message")).toEqual({ quotes: [], body: "plain message" });
    expect(parseQuotedUserMessage("> alpha\n> beta\n\n> gamma\n\nMy follow-up\nline 2")).toEqual({
      quotes: ["alpha\nbeta", "gamma"],
      body: "My follow-up\nline 2",
    });
    expect(parseQuotedUserMessage("> only quoted text")).toEqual({
      quotes: ["only quoted text"],
      body: "",
    });
    // A `>` appearing in the middle of a message is not treated as a leading quote card.
    expect(parseQuotedUserMessage("compare a > b\n> not leading")).toEqual({
      quotes: [],
      body: "compare a > b\n> not leading",
    });
  });
});
