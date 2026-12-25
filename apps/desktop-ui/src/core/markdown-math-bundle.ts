import type { Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { remarkSafeBreaks } from "./remark-safe-breaks";

export interface MathPluginBundle {
  readonly remarkPlugins: NonNullable<Options["remarkPlugins"]>;
  readonly rehypePlugins: NonNullable<Options["rehypePlugins"]>;
}

export const MATH_PLUGIN_BUNDLE: MathPluginBundle = {
  remarkPlugins: [remarkGfm, remarkSafeBreaks, [remarkMath, { singleDollarTextMath: false }]],
  rehypePlugins: [[rehypeKatex, { throwOnError: false, strict: false }]],
};
