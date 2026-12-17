/// <reference lib="webworker" />
import { tokenizeInProcess, type HighlightToken } from "./shiki-grammars";

export interface ShikiWorkerRequest {
  id: number;
  code: string;
  language: string;
}

export interface ShikiWorkerResponse {
  id: number;
  tokens?: HighlightToken[][];
  error?: string;
}

self.addEventListener("message", (event: MessageEvent<ShikiWorkerRequest>) => {
  const { id, code, language } = event.data;
  void tokenizeInProcess(code, language).then(
    (tokens) => {
      const response: ShikiWorkerResponse = { id, tokens };
      self.postMessage(response);
    },
    (err: unknown) => {
      const response: ShikiWorkerResponse = {
        id,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(response);
    },
  );
});
