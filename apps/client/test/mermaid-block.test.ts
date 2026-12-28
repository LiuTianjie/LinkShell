import { describe, expect, it, vi } from "vitest";
import type { XmlAST } from "react-native-svg";

vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Modal: "Modal",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StatusBar: "StatusBar",
  StyleSheet: { hairlineWidth: 0.5, create: <T>(s: T) => s },
  View: "View",
}));
vi.mock("react-native-gesture-handler", () => ({
  Gesture: {},
  GestureDetector: "GestureDetector",
  GestureHandlerRootView: "GestureHandlerRootView",
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: "Animated.View" },
  runOnJS: (fn: unknown) => fn,
  useAnimatedStyle: () => ({}),
  useSharedValue: (v: unknown) => ({ value: v }),
  withSpring: (v: unknown) => v,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: "SafeAreaProvider",
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("react-native-svg", () => ({
  parse: vi.fn(),
  SvgAst: "SvgAst",
}));
vi.mock("@/components/fixed-text", () => ({ Text: "Text" }));
vi.mock("@/components/icon", () => ({ Icon: "Icon" }));
vi.mock("@/lib/content-width", () => ({ useContentWidth: () => 390 }));
vi.mock("@/lib/haptics", () => ({ haptics: { selection: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/locale", () => ({ useLocale: () => ({ pick: (v: { zh: string }) => v.zh, t: (k: string) => k }) }));
vi.mock("@/lib/native-status-bar", () => ({ nativeStatusBar: false }));
vi.mock("@/lib/window-dimensions", () => ({ useAppWindowDimensions: () => ({ width: 390, height: 844 }) }));
vi.mock("@/theme/type", () => ({ mono: "Menlo", radius: { control: 12 }, type: { caption: {} } }));

const { sanitizeMermaidAstForRnSvg } = await import("../src/components/mermaid-block");

describe("Mobile Mermaid SVG AST sanitizer", () => {
  it("strips RN-invalid CSS style objects, web-only props, normalizes fontSize/baseline, and decodes XML entities", () => {
    const ast: XmlAST = {
      tag: "svg",
      parent: null,
      Tag: (() => null) as unknown as XmlAST["Tag"],
      props: {
        xmlns: "http://www.w3.org/2000/svg",
        viewBox: "0 0 426 175",
        width: "100%",
        style: { maxWidth: "426px" },
        class: "mermaid mermaid-flowchart",
        role: "img",
        ariaRoledescription: "flowchart",
        dataMermaidVersion: "13.0.0",
        fontFamily: "-apple-system, PingFang SC, sans-serif",
        fontSize: "14px",
      },
      children: [
        {
          tag: "text",
          parent: null,
          Tag: (() => null) as unknown as XmlAST["Tag"],
          props: {
            x: "0",
            y: "4.62",
            textAnchor: "middle",
            dominantBaseline: "central",
            xmlSpace: "preserve",
            dataAst: "n:A",
          },
          children: ["A &lt; B &amp; C &gt; D"],
        },
      ],
    };

    const sanitized = sanitizeMermaidAstForRnSvg(ast);
    expect(sanitized.props.style).toBeUndefined();
    expect(sanitized.props.width).toBeUndefined();
    expect(sanitized.props.fontFamily).toBeUndefined();
    expect(sanitized.props.dataMermaidVersion).toBeUndefined();
    expect(sanitized.props.viewBox).toBe("0 0 426 175");
    expect(sanitized.props.fontSize).toBe("14");

    const textNode = sanitized.children[0] as XmlAST;
    expect(textNode.props.dominantBaseline).toBeUndefined();
    expect(textNode.props.alignmentBaseline).toBe("middle");
    expect(textNode.props.xmlSpace).toBeUndefined();
    expect(textNode.props.dataAst).toBeUndefined();
    expect(textNode.children).toEqual(["A < B & C > D"]);
  });
});
