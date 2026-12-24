import { createContext } from 'react';

// Portaled confirmations and forms share the shell's layout, including narrow desktop windows.
export const MobileSettingsContext = createContext<'touch' | 'keyboard' | null>(null);
