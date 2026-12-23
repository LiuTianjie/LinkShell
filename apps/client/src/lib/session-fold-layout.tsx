import { createContext, use } from "react";

interface SessionFoldLayout {
  bottomReserved: number;
}

export const SessionFoldLayoutContext = createContext<SessionFoldLayout | null>(null);
export const useSessionFoldLayout = () => use(SessionFoldLayoutContext);
