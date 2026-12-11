import { createContext, useContext } from 'react';

export const CanvasActionsContext = createContext(null);

export function useCanvasActions() {
  return useContext(CanvasActionsContext);
}
