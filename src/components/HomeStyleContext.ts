import { createContext, useContext } from 'react';
import { defaultHomeStyle, type HomeStyle } from '../lib/homeStyles';

export const HomeStyleContext = createContext<HomeStyle>(defaultHomeStyle);

export function useHomeStyle(): HomeStyle {
  return useContext(HomeStyleContext);
}

export const dismissOnBackdrop = {
  classic: true,
  windows: false,
  macos: false,
} as const satisfies Record<HomeStyle, boolean>;
