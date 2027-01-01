import { describe, expect, it } from "vitest";
import { defaultDictation, learnCorrections, voiceLexicon } from "../src/lib/voice-lexicon";

describe("on-device dictation vocabulary", () => {
  it("learns corrections as hints without turning ambiguous words into permanent substitutions", () => {
    const before = "帮我看一下这块儿的日志，检查抽屉有没有过期。";
    const after = "帮我看一下 Docker 的日志，检查 token 有没有过期。";
    const pref = learnCorrections(defaultDictation, before, after);
    expect(pref.learned).toEqual(["Docker", "token"]);
    const lexicon = voiceLexicon(pref, ["/work/private/MyProject"]);
    expect(lexicon.hints.split("\n").slice(0, 3)).toEqual(["MyProject", "Docker", "token"]);
    expect(lexicon.correct("打开抽屉")).toBe("打开抽屉");
    expect(learnCorrections(pref, "部署应用", "部署应用 --secret=hidden")).toBe(pref);
    const off = { ...pref, learn: false };
    expect(learnCorrections(off, before, after)).toBe(off);
  });

  it("honors explicit aliases, preserving terminal text and code paths", () => {
    const pref = { ...defaultDictation, vocabulary: "林克秀 => LinkShell\nfoo.bar => Example\nReact Native" };
    const input = "林克秀，foo.bar，fooXbar，/src/foo.bar";
    const raw = "github reactnative react native.";
    expect(voiceLexicon(pref, []).correct(raw)).toBe(raw);
    expect(voiceLexicon(pref, []).correct(input)).toBe("LinkShell，Example，fooXbar，/src/foo.bar");
    expect(voiceLexicon(pref, [], true).correct(input)).toBe(input);
  });
});
