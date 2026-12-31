import { useEffect, useState } from "react";
import { hasHostFeature } from "@linkshell/client-core";
import type { MethodResult } from "@linkshell/wire";
import type { Connection } from "../../core";

export interface ContentHit {
  connection: Connection;
  hit: MethodResult<"sessions.search">["results"][number];
}

const NONE: ContentHit[] = [];

/** Asks every computer that can search its messages, shortly after typing pauses. */
export function useContentSearch(connections: readonly Connection[], query: string): ContentHit[] {
  const [result, setResult] = useState<{ query: string; hits: ContentHit[] }>({ query: "", hits: NONE });
  useEffect(() => {
    if (!query) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      const searching = connections.filter((connection) => {
        const { status, machine } = connection.store.getState();
        return status === "online" && hasHostFeature(machine, "contentSearch");
      });
      void Promise.all(searching.map((connection) =>
        connection.link.call("sessions.search", { query, limit: 20 }).then(
          ({ results }) => results.map((hit) => ({ connection, hit })),
          () => NONE,
        ),
      )).then((found) => {
        if (!cancelled) setResult({ query, hits: found.flat().sort((a, b) => b.hit.ts - a.hit.ts) });
      });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connections, query]);
  // Matches for what is no longer typed are not shown.
  return result.query === query ? result.hits : NONE;
}
