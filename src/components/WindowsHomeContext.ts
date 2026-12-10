import { createContext, useContext } from 'react';

export const WindowsHomeContext = createContext(false);

export function useWindowsHome() {
  return useContext(WindowsHomeContext);
}
