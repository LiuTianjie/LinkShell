import { transcriptAdapter, type AsyncQuestion } from "@linkshell/client-core";
import { createContext, useContext } from "react";

export const Transcript = createContext(transcriptAdapter());
export const useTranscript = () => useContext(Transcript);

/** The session a timeline belongs to, so rows can open session-scoped screens (a sub-agent's sheet). */
export const TimelineSession = createContext<string | undefined>(undefined);

export function useTimelineSession(): string | undefined {
  return useContext(TimelineSession);
}

const NOTHING_WAITING: ReadonlySet<string> = new Set();

/** The tool calls held for the user's permission: they wait, they don't run. */
export const TimelineWaiting = createContext<ReadonlySet<string>>(NOTHING_WAITING);

export function useTimelineWaiting(): ReadonlySet<string> {
  return useContext(TimelineWaiting);
}

/**
 * The end-of-turn box whose reply buttons still answer (see `openWrapUp`), and how a button sends its
 * words (set where the session can be sent to). Without it every box is drawn as it was left.
 */
export interface TimelineWrapUp {
  open?: string;
  reply: (message: string) => Promise<void>;
}
export const TimelineWrapUp = createContext<TimelineWrapUp | undefined>(undefined);

export function useTimelineWrapUp(): TimelineWrapUp | undefined {
  return useContext(TimelineWrapUp);
}

/** Opens a side conversation about a passage picked in a reply (set where the agent has side conversations). */
export const TimelineSide = createContext<((quote: string) => void) | undefined>(undefined);

export function useTimelineSide(): ((quote: string) => void) | undefined {
  return useContext(TimelineSide);
}

/** Forks the session after the reply with this id (set where the session can be forked). */
export const TimelineFork = createContext<((itemId: string) => void) | undefined>(undefined);

export function useTimelineFork(): ((itemId: string) => void) | undefined {
  return useContext(TimelineFork);
}

/** Quick actions from timeline messages into the active session composer (quote / refill). */
export interface TimelineComposerActionsValue {
  quote: (text: string, source?: string) => void;
  reuse: (text: string) => void;
}
export const TimelineComposerActions = createContext<TimelineComposerActionsValue | undefined>(undefined);

export function useTimelineComposerActions(): TimelineComposerActionsValue | undefined {
  return useContext(TimelineComposerActions);
}

/**
 * Async questions in this timeline: which are answered, and how to answer one (set where the session can be
 * sent to). Without it the questions show as text, the way an older host's do.
 */
export interface TimelineQuestions {
  /** The answer given to each question answered so far, by its id. */
  answered: ReadonlyMap<string, string>;
  /** Defined by newer hosts: active questions have a pinned answer card. */
  pending?: ReadonlySet<string>;
  answer: (question: AsyncQuestion, answer: string) => Promise<void>;
}
export const TimelineQuestions = createContext<TimelineQuestions | undefined>(undefined);

export function useTimelineQuestions(): TimelineQuestions | undefined {
  return useContext(TimelineQuestions);
}
